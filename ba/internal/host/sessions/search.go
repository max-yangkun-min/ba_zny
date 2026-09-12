package sessions

// Read-only search over rebuildable session projections. GET requests never
// rebuild or mutate the derived tables; stale conversation rows use a bounded
// JSONL scan instead.

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

const (
	MaxSearchQueryLength      = 200
	MaxSearchResults          = 100
	StaleSearchCandidateCap   = 200
	SearchHistoryByteBudget   = 2 * 1024 * 1024
	SearchHistoryMaxLineBytes = 4 * 1024 * 1024
	SearchSnippetLeadRunes    = 10
	SearchSnippetTrailRunes   = 50
	SearchSnippetMaxRunes     = 100
	SearchMaxMessageRunes     = 20_000
	SearchMaxBodyRunes        = 2_000_000
)

var ErrInvalidSearchQuery = errors.New("search query must contain 2 to 200 characters")

type SearchMatch string

const (
	SearchMatchTitle   SearchMatch = "title"
	SearchMatchContent SearchMatch = "content"
	SearchMatchName    SearchMatch = "name"
	SearchMatchPath    SearchMatch = "path"
)

type SearchItem struct {
	Type    string      `json:"type"`
	Session Session     `json:"session"`
	Snippet string      `json:"snippet"`
	Matched SearchMatch `json:"matched"`
	Path    string      `json:"path,omitempty"`
	Name    string      `json:"name,omitempty"`
}
type SearchResult struct {
	Items     []SearchItem `json:"items"`
	Truncated bool         `json:"truncated"`
	Indexing  bool         `json:"indexing"`
}

func NormalizeSearchQuery(query string) (string, error) {
	value := strings.TrimSpace(query)
	n := utf8.RuneCountInString(value)
	if n < 2 || n > MaxSearchQueryLength {
		return "", ErrInvalidSearchQuery
	}
	return value, nil
}

func MakeSearchSnippet(text, query string) string {
	text = strings.Join(strings.Fields(text), " ")
	if text == "" || query == "" {
		return ""
	}
	tr := []rune(text)
	qr := []rune(searchLower(query))
	lr, lowerToOriginal := lowerRunesWithMap(tr)
	start := findRuneSubsequence(lr, qr)
	if start < 0 {
		return truncateSearchRunes(text, SearchSnippetMaxRunes)
	}
	// Unicode lowercasing can expand one source rune into several runes (for
	// example, U+0130).  Convert the match back to source-rune offsets before
	// slicing; using the lowercased index directly can otherwise panic.
	matchBegin := lowerToOriginal[start]
	matchEnd := lowerToOriginal[start+len(qr)-1] + 1
	begin := matchBegin - SearchSnippetLeadRunes
	if begin < 0 {
		begin = 0
	}
	end := matchEnd + SearchSnippetTrailRunes
	if end > len(tr) {
		end = len(tr)
	}
	out := string(tr[begin:end])
	if begin > 0 {
		out = "…" + out
	}
	if end < len(tr) {
		out += "…"
	}
	if utf8.RuneCountInString(out) > SearchSnippetMaxRunes {
		out = truncateSearchRunes(out, SearchSnippetMaxRunes) + "…"
	}
	return out
}
func lowerRunes(in []rune) []rune {
	return []rune(searchLower(string(in)))
}

func lowerRunesWithMap(in []rune) ([]rune, []int) {
	lower := []rune(searchLower(string(in)))
	mapping := make([]int, 0, len(in))
	// Use the whole-string transform for contextual mappings (Greek final
	// sigma), while per-rune transforms provide expansion lengths for the
	// reverse offset map (e.g. U+0130 -> i + combining dot).
	for i, r := range in {
		count := len([]rune(searchLower(string(r))))
		for j := 0; j < count; j++ {
			mapping = append(mapping, i)
		}
	}
	if len(mapping) != len(lower) {
		mapping = mapping[:0]
		for i := range lower {
			if i < len(in) {
				mapping = append(mapping, i)
			} else {
				mapping = append(mapping, len(in)-1)
			}
		}
	}
	return lower, mapping
}

// searchLower follows Python str.lower() for contextual Unicode mappings
// (notably Greek final sigma), unlike strings.ToLower's rune-by-rune mapping.
func searchLower(value string) string { return cases.Lower(language.Und).String(value) }
func findRuneSubsequence(haystack, needle []rune) int {
	if len(needle) == 0 || len(needle) > len(haystack) {
		return -1
	}
	for i := 0; i <= len(haystack)-len(needle); i++ {
		if string(haystack[i:i+len(needle)]) == string(needle) {
			return i
		}
	}
	return -1
}
func truncateSearchRunes(value string, max int) string {
	r := []rune(value)
	if len(r) <= max {
		return value
	}
	return string(r[:max])
}

type conversationSearchRow struct {
	session Session
	body    string
	matched SearchMatch
}
type fileSearchRow struct {
	session    Session
	path, name string
	matched    SearchMatch
}
type staleSearchSession struct{ session Session }

func qualifiedSessionColumns(alias string) string {
	parts := strings.Split(sessionColumns, ",")
	for i := range parts {
		parts[i] = alias + "." + parts[i]
	}
	return strings.Join(parts, ",")
}

func (r *Reader) Search(ctx context.Context, workspace, userID, query string, limit int) (SearchResult, error) {
	if r == nil || r.db == nil {
		return SearchResult{}, errors.New("session reader is not configured")
	}
	q, err := NormalizeSearchQuery(query)
	if err != nil {
		return SearchResult{}, err
	}
	if limit < 1 {
		limit = 1
	}
	if limit > MaxSearchResults {
		limit = MaxSearchResults
	}
	userID = strings.TrimSpace(userID)
	if userID == "" {
		return SearchResult{Items: []SearchItem{}}, nil
	}
	lower := searchLower(q)
	conversations, stale, err := r.searchConversationRows(ctx, workspace, userID, lower)
	if err != nil {
		return SearchResult{}, err
	}
	stale, err = r.filterStaleSearchSessions(ctx, stale)
	if err != nil {
		return SearchResult{}, err
	}
	staleHits, staleTruncated := r.searchStaleConversations(ctx, workspace, stale, q)
	conversations = mergeConversationRows(conversations, staleHits)
	files, err := r.searchFileRows(ctx, userID, lower)
	if err != nil {
		if !isMissingSearchTable(err) {
			return SearchResult{}, err
		}
	}
	items := make([]SearchItem, 0, len(conversations)+len(files))
	for _, row := range conversations {
		source := row.body
		if row.matched == SearchMatchTitle {
			source = row.session.Intent
		}
		items = append(items, SearchItem{Type: "conversation", Session: row.session, Snippet: MakeSearchSnippet(source, q), Matched: row.matched})
	}
	for _, row := range files {
		items = append(items, SearchItem{Type: "file", Session: row.session, Snippet: row.path, Matched: row.matched, Path: row.path, Name: row.name})
	}
	eligible := items[:0]
	checked := make(map[string]bool)
	seenPolicy := make(map[string]struct{})
	for _, item := range items {
		if _, seen := seenPolicy[item.Session.ID]; seen {
			if checked[item.Session.ID] {
				eligible = append(eligible, item)
			}
			continue
		}
		allowed, err := r.searchSessionAllowed(ctx, item.Session.ID)
		if err != nil {
			return SearchResult{}, err
		}
		checked[item.Session.ID] = allowed
		seenPolicy[item.Session.ID] = struct{}{}
		if allowed {
			eligible = append(eligible, item)
		}
	}
	items = eligible
	sortSearchItems(items)
	truncated := staleTruncated || len(items) > limit
	if len(items) > limit {
		items = items[:limit]
	}
	fileIndexing, err := r.fileIndexing(ctx, workspace, userID)
	if err != nil {
		return SearchResult{}, err
	}
	return SearchResult{Items: items, Truncated: truncated, Indexing: len(stale) > 0 || fileIndexing}, nil
}

func (r *Reader) filterStaleSearchSessions(ctx context.Context, rows []staleSearchSession) ([]staleSearchSession, error) {
	out := rows[:0]
	for _, row := range rows {
		allowed, err := r.searchSessionAllowed(ctx, row.session.ID)
		if err != nil {
			return nil, err
		}
		if allowed {
			out = append(out, row)
		}
	}
	return out, nil
}

// searchSessionAllowed keeps global search limited to local, ordinary
// sessions. The optional tables are absent in old databases, in which case
// their predicates are simply unavailable rather than making title search
// fail.
func (r *Reader) searchSessionAllowed(ctx context.Context, sessionID string) (bool, error) {
	var marker string
	err := r.db.QueryRowContext(ctx, `SELECT session_id FROM agent_board_session WHERE session_id=`+r.bind(1)+` LIMIT 1`, sessionID).Scan(&marker)
	if err == nil {
		return false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) && !isMissingSearchTable(err) {
		return false, err
	}
	var runtimeType string
	err = r.db.QueryRowContext(ctx, `SELECT runtime_type FROM session_runtime WHERE session_id=`+r.bind(1), sessionID).Scan(&runtimeType)
	if err == nil {
		if runtimeType == "daemon" || runtimeType == "native" {
			return false, nil
		}
		// sandbox sessions still need the service-route ownership check below.
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) && !isMissingSearchTable(err) {
		return false, err
	}
	// In direct multi-instance mode only the service owning a session may read
	// its local history/workspace. A missing routing table means routing is not
	// enabled and therefore remains permissive.
	var serviceURL, currentURL string
	if currentURL = strings.TrimSpace(os.Getenv("BLADE_AGENT_SERVICE_URL")); currentURL != "" {
		if !strings.Contains(currentURL, "://") {
			currentURL = "http://" + currentURL
		}
		currentURL = strings.TrimRight(currentURL, "/")
		err = r.db.QueryRowContext(ctx, `SELECT service_url FROM session_service_routes WHERE session_id=`+r.bind(1), sessionID).Scan(&serviceURL)
		if err == nil {
			if strings.TrimRight(serviceURL, "/") != currentURL {
				return false, nil
			}
		} else if !errors.Is(err, sql.ErrNoRows) && !isMissingSearchTable(err) {
			return false, err
		}
	}
	return true, nil
}

func mergeConversationRows(base []conversationSearchRow, extra []conversationSearchRow) []conversationSearchRow {
	seen := make(map[string]bool, len(base)+len(extra))
	out := make([]conversationSearchRow, 0, len(base)+len(extra))
	for _, x := range base {
		seen[x.session.ID] = true
		out = append(out, x)
	}
	for _, x := range extra {
		if !seen[x.session.ID] {
			seen[x.session.ID] = true
			out = append(out, x)
		}
	}
	return out
}
func sortSearchItems(items []SearchItem) {
	sort.SliceStable(items, func(i, j int) bool {
		cat := func(x SearchItem) int {
			if x.Matched == SearchMatchTitle || x.Matched == SearchMatchName {
				return 0
			}
			return 1
		}
		a, b := cat(items[i]), cat(items[j])
		if a != b {
			return a < b
		}
		if !items[i].Session.UpdatedAt.Equal(items[j].Session.UpdatedAt) {
			return items[i].Session.UpdatedAt.After(items[j].Session.UpdatedAt)
		}
		left, right := items[i].Path, items[j].Path
		if left == "" {
			left = items[i].Session.ID
		}
		if right == "" {
			right = items[j].Session.ID
		}
		return left < right
	})
}

func (r *Reader) searchConversationRows(ctx context.Context, workspace, userID, lower string) ([]conversationSearchRow, []staleSearchSession, error) {
	pattern := "%" + escapeSearchLike(lower) + "%"
	q := `SELECT ` + qualifiedSessionColumns("s") + `, d.body FROM sessions s LEFT JOIN session_search_documents d ON d.session_id=s.id WHERE s.user_id=` + r.bind(1) + ` AND (LOWER(s.intent) LIKE ` + r.bind(2) + ` ESCAPE '\' OR (d.user_id=` + r.bind(3) + ` AND LOWER(d.body) LIKE ` + r.bind(4) + ` ESCAPE '\')) ORDER BY s.updated_at DESC, s.id`
	rows, err := r.db.QueryContext(ctx, q, userID, pattern, userID, pattern)
	if err != nil {
		if isMissingSearchTable(err) {
			return r.searchTitlesWithoutProjection(ctx, userID, lower)
		}
		return nil, nil, err
	}
	// Keep the connection leased by rows from escaping on any early return.
	// SQLite production runs with a single connection, so a Scan/finish error
	// must not strand that connection and make the next search wait forever.
	defer rows.Close()
	out := []conversationSearchRow{}
	seen := map[string]bool{}
	for rows.Next() {
		var body sql.NullString
		dest := newSessionScanDest(&body)
		if err := rows.Scan(dest.values...); err != nil {
			return nil, nil, err
		}
		s, err := dest.finish()
		if err != nil {
			return nil, nil, err
		}
		if seen[s.ID] {
			continue
		}
		seen[s.ID] = true
		m := SearchMatchContent
		if containsSearch(s.Intent, lower) {
			m = SearchMatchTitle
		}
		out = append(out, conversationSearchRow{session: s, body: body.String, matched: m})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, nil, err
	}
	// SQLite is configured with a single connection in production. Close the
	// result set before querying the stale signatures below, otherwise the
	// nested query would wait forever for the only connection.
	if err := rows.Close(); err != nil {
		return nil, nil, err
	}
	stale, err := r.staleSearchSessions(ctx, userID, workspace)
	if err != nil {
		return nil, nil, err
	}
	filtered := out[:0]
	for _, x := range out {
		if !containsStale(stale, x.session.ID) || x.matched == SearchMatchTitle {
			filtered = append(filtered, x)
		}
	}
	return filtered, stale, nil
}
func containsStale(rows []staleSearchSession, id string) bool {
	for _, x := range rows {
		if x.session.ID == id {
			return true
		}
	}
	return false
}
func (r *Reader) searchTitlesWithoutProjection(ctx context.Context, userID, lower string) ([]conversationSearchRow, []staleSearchSession, error) {
	q := `SELECT ` + sessionColumns + ` FROM sessions WHERE user_id=` + r.bind(1) + ` AND LOWER(intent) LIKE ` + r.bind(2) + ` ESCAPE '\' ORDER BY updated_at DESC,id`
	rows, e := r.db.QueryContext(ctx, q, userID, "%"+escapeSearchLike(lower)+"%")
	if e != nil {
		return nil, nil, e
	}
	defer rows.Close()
	out := []conversationSearchRow{}
	for rows.Next() {
		dest := newSessionScanDest()
		if e := rows.Scan(dest.values...); e != nil {
			return nil, nil, e
		}
		s, e := dest.finish()
		if e != nil {
			return nil, nil, e
		}
		out = append(out, conversationSearchRow{session: s, matched: SearchMatchTitle})
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	rows.Close()
	stale, err := r.allSearchSessions(ctx, userID)
	return out, stale, err
}

func (r *Reader) searchFileRows(ctx context.Context, userID, lower string) ([]fileSearchRow, error) {
	pattern := "%" + escapeSearchLike(lower) + "%"
	q := `SELECT ` + qualifiedSessionColumns("s") + `,f.path,f.name FROM sessions s JOIN session_search_files f ON f.session_id=s.id WHERE s.user_id=` + r.bind(1) + ` AND f.user_id=` + r.bind(2) + ` AND (LOWER(f.name) LIKE ` + r.bind(3) + ` ESCAPE '\' OR LOWER(f.path) LIKE ` + r.bind(4) + ` ESCAPE '\') ORDER BY s.updated_at DESC,f.path`
	rows, e := r.db.QueryContext(ctx, q, userID, userID, pattern, pattern)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []fileSearchRow{}
	for rows.Next() {
		var path, name string
		dest := newSessionScanDest(&path, &name)
		if e := rows.Scan(dest.values...); e != nil {
			return nil, e
		}
		s, e := dest.finish()
		if e != nil {
			return nil, e
		}
		m := SearchMatchPath
		if containsSearch(strings.ToLower(name), lower) {
			m = SearchMatchName
		}
		out = append(out, fileSearchRow{session: s, path: path, name: name, matched: m})
	}
	return out, rows.Err()
}

func (r *Reader) staleSearchSessions(ctx context.Context, userID, workspace string) ([]staleSearchSession, error) {
	q := `SELECT ` + qualifiedSessionColumns("s") + `,d.history_signature FROM sessions s LEFT JOIN session_search_documents d ON d.session_id=s.id WHERE s.user_id=` + r.bind(1) + ` ORDER BY s.updated_at DESC,s.id`
	rows, e := r.db.QueryContext(ctx, q, userID)
	if e != nil {
		if isMissingSearchTable(e) {
			return r.allSearchSessions(ctx, userID)
		}
		return nil, e
	}
	defer rows.Close()
	out := []staleSearchSession{}
	for rows.Next() {
		var sig sql.NullString
		dest := newSessionScanDest(&sig)
		if e := rows.Scan(dest.values...); e != nil {
			return nil, e
		}
		s, e := dest.finish()
		if e != nil {
			return nil, e
		}
		path := historyPath(workspace, s)
		if !sig.Valid || !historySignatureMatches(path, sig.String) {
			out = append(out, staleSearchSession{session: s})
		}
	}
	return out, rows.Err()
}

func (r *Reader) fileIndexing(ctx context.Context, workspace, userID string) (bool, error) {
	// Python startup reconciliation runs in a different process from this Go
	// reader.  A durable ready generation is required before marker rows can be
	// interpreted; otherwise an old ready marker may race the first startup
	// scan and make stale file rows look complete.
	startupGeneration, startupReady := readSearchStartupState(workspace)
	if !startupReady {
		return true, nil
	}
	// An empty marker is used by older writers; current Python writers persist a
	// ``pending:<generation>`` marker before enqueueing.  A pending generation is
	// authoritative even if its source disappears; legacy empty/missing markers
	// still require the historical workspace probe below.
	q := `SELECT s.id,i.indexed_at FROM sessions s LEFT JOIN session_search_file_indexes i ON i.session_id=s.id WHERE s.user_id=` + r.bind(1) + ` AND (i.session_id IS NULL OR i.indexed_at='' OR i.indexed_at LIKE 'pending:%') ORDER BY s.updated_at DESC,s.id`
	rows, err := r.db.QueryContext(ctx, q, userID)
	if err != nil {
		if isMissingSearchTable(err) {
			return true, nil
		}
		return false, err
	}
	type fileIndexCandidate struct {
		id      string
		pending bool
	}
	var ids []fileIndexCandidate
	for rows.Next() {
		var id string
		var indexedAt sql.NullString
		if err := rows.Scan(&id, &indexedAt); err != nil {
			return false, err
		}
		if indexedAt.Valid && strings.HasPrefix(indexedAt.String, "pending:") {
			ids = append(ids, fileIndexCandidate{id: id, pending: true})
			continue
		}
		ids = append(ids, fileIndexCandidate{id: id})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return false, err
	}
	if err := rows.Close(); err != nil {
		return false, err
	}
	for _, candidate := range ids {
		id := candidate.id
		allowed, err := r.searchSessionAllowed(ctx, id)
		if err != nil {
			return false, err
		}
		if !allowed {
			continue
		}
		if candidate.pending {
			// A pending generation is the durable source of truth.  It remains
			// incomplete even when the workspace disappears or becomes unreadable
			// after fencing, so do not make the status depend on a filesystem probe.
			return true, nil
		}
		session, err := r.Get(ctx, id)
		if err != nil || session == nil {
			continue
		}
		resolvedSession := *session
		if r.userIDResolver != nil && sessionWorkspaceUsesUserHome(session.WorkspacePath) {
			var resolveErr error
			resolvedSession, resolveErr = ResolveSessionOwner(ctx, *session, r.userIDResolver)
			if resolveErr != nil {
				// Search status is a best-effort projection.  Python's
				// indexing_for_user keeps the endpoint available and reports
				// indexing=true when its durable marker cannot be inspected.  A
				// transient Blade OS identity lookup has the same meaning: keep the
				// already indexed conversation/file rows visible, but never claim
				// that the file projection is complete.
				return true, nil
			}
		}
		if r.userHomeProductionOnly && sessionWorkspaceUsesUserHome(resolvedSession.WorkspacePath) {
			// A successful identity lookup is not enough: the authoritative
			// mount may still be absent or unsafe. Keep the status conservative
			// until the home becomes available instead of treating stale rows as
			// fully indexed.
			if _, ok := resolveSessionUserHomeAtProductionRoot(resolvedSession, searchUserFilesRoot); !ok {
				return true, nil
			}
		}
		productionRoot := ""
		if r.userHomeProductionOnly {
			productionRoot = searchUserFilesRoot
		}
		if root, ok := resolveSessionWorkspaceWithProductionRootMode(
			workspace, resolvedSession, productionRoot, r.userHomeProductionOnly,
		); ok {
			// The configured workspace root is authoritative and may be a
			// trusted symlink (the file handlers pin the same root). Follow
			// that root here; descendant symlinks are not inspected by this
			// status-only probe.
			info, statErr := os.Stat(root)
			if statErr == nil && info.IsDir() {
				if !searchStartupStateStillReady(workspace, startupGeneration) {
					return true, nil
				}
				return true, nil
			}
		}
	}
	if !searchStartupStateStillReady(workspace, startupGeneration) {
		return true, nil
	}
	return false, nil
}
func (r *Reader) allSearchSessions(ctx context.Context, userID string) ([]staleSearchSession, error) {
	rows, e := r.db.QueryContext(ctx, `SELECT `+sessionColumns+` FROM sessions WHERE user_id=`+r.bind(1)+` ORDER BY updated_at DESC,id`, userID)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []staleSearchSession{}
	for rows.Next() {
		dest := newSessionScanDest()
		if e := rows.Scan(dest.values...); e != nil {
			return nil, e
		}
		s, e := dest.finish()
		if e != nil {
			return nil, e
		}
		out = append(out, staleSearchSession{session: s})
	}
	return out, rows.Err()
}
func historyPath(workspace string, s Session) string {
	return filepath.Join(workspace, s.ID, ".blade", "history", "session.jsonl")
}
func historySignatureMatches(path, indexed string) bool {
	st, err := os.Stat(path)
	if err != nil {
		// Python treats transient stat/permission failures as inconclusive and
		// keeps the existing projection. Only a confirmed missing source can be
		// classified from the signature alone.
		if errors.Is(err, os.ErrNotExist) {
			return indexed == "missing"
		}
		return true
	}
	current := fmt.Sprintf("%d:%d", st.Size(), st.ModTime().UnixNano())
	if indexed == current {
		return true
	}
	parts := strings.SplitN(indexed, ":", 2)
	if len(parts) != 2 {
		return false
	}
	oldSize, err := parseInt64(parts[0])
	if err != nil || st.Size() <= oldSize {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	if _, err := f.Seek(oldSize, io.SeekStart); err != nil {
		return false
	}
	appended, err := io.ReadAll(io.LimitReader(f, SearchHistoryByteBudget+1))
	if err != nil || int64(len(appended)) > SearchHistoryByteBudget {
		return false
	}
	for _, line := range strings.Split(string(appended), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry map[string]any
		if json.Unmarshal([]byte(line), &entry) != nil {
			return false
		}
		kind, _ := entry["kind"].(string)
		if kind != "post_chat_followup" && kind != "turn_timing" && kind != "run_timing" {
			return false
		}
	}
	return true
}

func parseInt64(value string) (int64, error) {
	var n int64
	_, err := fmt.Sscan(value, &n)
	return n, err
}

func (r *Reader) searchStaleConversations(ctx context.Context, workspace string, stale []staleSearchSession, q string) ([]conversationSearchRow, bool) {
	out := []conversationSearchRow{}
	// Title matches are already represented by SQL and are not candidates for
	// the expensive history scan. Excluding them before applying the cap keeps
	// fallback coverage identical to Python.
	nonTitle := stale[:0]
	for _, candidate := range stale {
		if !containsSearch(candidate.session.Intent, q) {
			nonTitle = append(nonTitle, candidate)
		}
	}
	stale = nonTitle
	truncated := len(stale) > StaleSearchCandidateCap
	if truncated {
		stale = stale[:StaleSearchCandidateCap]
	}
	for _, candidate := range stale {
		select {
		case <-ctx.Done():
			return out, truncated
		default:
		}
		body, ok := scanHistoryForQuery(ctx, workspace, candidate.session.ID, q)
		if ok {
			out = append(out, conversationSearchRow{session: candidate.session, body: body, matched: SearchMatchContent})
		}
	}
	return out, truncated
}
func scanHistoryForQuery(ctx context.Context, workspace, sessionID, q string) (string, bool) {
	relative := filepath.Join(sessionID, ".blade", "history", "session.jsonl")
	f, err := openHistoryNoFollow(workspace, relative)
	if err != nil {
		return "", false
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), SearchHistoryMaxLineBytes)
	var read int64
	entries := make([]map[string]any, 0, 128)
	for scanner.Scan() {
		select {
		case <-ctx.Done():
			return "", false
		default:
		}
		line := scanner.Bytes()
		// Scanner strips the newline; count the delimiter as Python's
		// line-oriented byte reader does so the fallback remains bounded.
		read += int64(len(line)) + 1
		if read > SearchHistoryByteBudget {
			return "", false
		}
		var raw map[string]any
		if json.Unmarshal(line, &raw) != nil {
			continue
		}
		entries = append(entries, raw)
	}
	if err := scanner.Err(); err != nil {
		return "", false
	}
	byID := make(map[string]map[string]any, len(entries))
	active, sawRewind := "", false
	for _, raw := range entries {
		kind, _ := raw["kind"].(string)
		if kind == "rewind_marker" {
			sawRewind = true
			if target, ok := raw["target_id"].(string); ok {
				active = target
			} else {
				active = ""
			}
			continue
		}
		if kind == "session_header" || kind == "post_chat_followup" || kind == "turn_timing" || kind == "run_timing" {
			continue
		}
		id, _ := raw["id"].(string)
		if id == "" {
			continue
		}
		byID[id] = raw
		if activate, ok := raw["activate_branch"].(bool); !ok || activate {
			active = id
		}
	}
	chain := make([]map[string]any, 0, len(byID))
	if active == "" && len(byID) == 0 && !sawRewind {
		chain = entries
	}
	visited := map[string]struct{}{}
	for active != "" {
		if _, ok := visited[active]; ok {
			break
		}
		visited[active] = struct{}{}
		raw, ok := byID[active]
		if !ok {
			break
		}
		chain = append(chain, raw)
		active, _ = raw["parent_id"].(string)
	}
	var body strings.Builder
	bodyRunes := 0
	for i := len(chain) - 1; i >= 0; i-- {
		raw := chain[i]
		if raw["kind"] != "message" {
			continue
		}
		msg, _ := raw["message"].(map[string]any)
		if msg == nil {
			continue
		}
		role, _ := msg["role"].(string)
		if role != "user" && role != "assistant" {
			continue
		}
		text := stripSystemReminders(extractSearchText(msg["content"]))
		if strings.HasPrefix(text, "__FILE__:") {
			continue
		}
		text = truncateSearchRunes(text, SearchMaxMessageRunes)
		if text == "" {
			continue
		}
		remaining := SearchMaxBodyRunes - bodyRunes
		if remaining <= 0 {
			break
		}
		if body.Len() > 0 {
			if remaining <= 2 {
				break
			}
			body.WriteString("\n\n")
			bodyRunes += 2
		}
		text = truncateSearchRunes(text, remaining)
		body.WriteString(text)
		bodyRunes += utf8.RuneCountInString(text)
	}
	result := body.String()
	if strings.Contains(searchLower(result), searchLower(q)) {
		return result, true
	}
	return "", false
}

func stripSystemReminders(text string) string {
	for {
		lower := strings.ToLower(text)
		start := strings.Index(lower, "<system-reminder>")
		if start < 0 {
			return text
		}
		rest := lower[start+len("<system-reminder>"):]
		end := strings.Index(rest, "</system-reminder>")
		if end < 0 {
			return text[:start]
		}
		text = text[:start] + text[start+len("<system-reminder>")+end+len("</system-reminder>"):]
	}
}
func extractSearchText(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []any:
		var b strings.Builder
		for _, part := range x {
			if m, ok := part.(map[string]any); ok && m["type"] == "text" {
				if t, ok := m["text"].(string); ok {
					b.WriteString(t)
				}
			}
		}
		return b.String()
	default:
		return ""
	}
}
func isMissingSearchTable(err error) bool {
	if err == nil {
		return false
	}
	s := strings.ToLower(err.Error())
	return strings.Contains(s, "no such table") || strings.Contains(s, "does not exist") || strings.Contains(s, "undefined table")
}
func escapeSearchLike(v string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(v)
}
func containsSearch(hay, needle string) bool {
	return strings.Contains(searchLower(hay), searchLower(needle))
}
