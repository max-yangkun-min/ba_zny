package sessions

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
	"regexp"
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

var ErrInvalidSearchQuery = errors.New("search query must contain 1 to 200 characters")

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
	if n < 1 || n > MaxSearchQueryLength {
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
func lowerRunesWithMap(in []rune) ([]rune, []int) {
	lower := []rune(searchLower(string(in)))
	mapping := make([]int, 0, len(in))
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
	snippet SnippetInfo
	matched SearchMatch
}
type fileSearchRow struct {
	session    Session
	path, name string
	matched    SearchMatch
}
type conversationMatches struct {
	rows      []conversationSearchRow
	truncated bool
	stale     bool
	deferred  bool
}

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
	exclusions, err := r.searchExclusions(ctx)
	if err != nil {
		return SearchResult{}, err
	}
	scope := "sessions.user_id=" + r.bind(1) + exclusions
	args := []any{userID, "%" + escapeSearchLike(lower) + "%"}
	titleMatch := r.searchTitlePredicate(2)
	titles, err := r.searchTitleRows(ctx, scope+" AND "+titleMatch, args, limit+1)
	if err != nil {
		return SearchResult{}, err
	}
	content, err := r.searchConversationRows(ctx, workspace, scope, []any{userID}, q, limit+1)
	if err != nil {
		return SearchResult{}, err
	}
	conversations := append(titles, content.rows...)
	files, err := r.searchFileRows(ctx, userID, lower, exclusions)
	if err != nil {
		if !isMissingSearchTable(err) {
			return SearchResult{}, err
		}
	}
	items := make([]SearchItem, 0, len(conversations)+len(files))
	for _, row := range conversations {
		snippet := row.snippet.Text
		if row.matched == SearchMatchTitle {
			snippet = MakeSearchSnippet(row.session.Intent, q)
		}
		items = append(items, SearchItem{Type: "conversation", Session: row.session, Snippet: snippet, Matched: row.matched})
	}
	for _, row := range files {
		items = append(items, SearchItem{Type: "file", Session: row.session, Snippet: row.path, Matched: row.matched, Path: row.path, Name: row.name})
	}
	sortSearchItems(items)
	truncated := content.truncated || len(items) > limit
	if len(items) > limit {
		items = items[:limit]
	}
	fileIndexing, err := r.fileIndexing(ctx, workspace, userID, exclusions)
	if err != nil {
		return SearchResult{}, err
	}
	return SearchResult{Items: items, Truncated: truncated, Indexing: content.stale || fileIndexing}, nil
}

// Global search excludes task sessions and Agent Board sessions. Some
// installations lack the optional tables, so check each once per search.
func (r *Reader) searchExclusions(ctx context.Context) (string, error) {
	filter := " AND (sessions.parent_session_id IS NULL OR NOT sessions.subagent_readonly)"
	for _, table := range []string{"scheduled_task_sessions", "agent_board_session"} {
		rows, err := r.db.QueryContext(ctx, "SELECT session_id FROM "+table+" WHERE 1=0")
		if isMissingRelation(err) {
			continue
		}
		if err != nil {
			return "", err
		}
		if err := rows.Close(); err != nil {
			return "", err
		}
		filter += " AND NOT EXISTS (SELECT 1 FROM " + table + " x WHERE x.session_id=sessions.id"
		if table == "scheduled_task_sessions" {
			filter += " AND x.task_id<>''"
		}
		filter += ")"
	}
	return filter, nil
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

func (r *Reader) searchTitlePredicate(bind int) string {
	return `LOWER(sessions.intent) LIKE ` + r.bind(bind) + ` ESCAPE '\'`
}

func (r *Reader) searchTitleRows(ctx context.Context, where string, args []any, limit int) ([]conversationSearchRow, error) {
	query := "SELECT " + sessionColumns + " FROM sessions WHERE " + where + " ORDER BY updated_at DESC,id LIMIT " + r.bind(len(args)+1)
	rows, err := r.db.QueryContext(ctx, query, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []conversationSearchRow
	for rows.Next() {
		session, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, conversationSearchRow{session: session, matched: SearchMatchTitle})
	}
	return out, rows.Err()
}

// searchConversationRows is the content search for both public endpoints.
// Only a small window around the first match crosses the database boundary.
func (r *Reader) searchConversationRows(ctx context.Context, workspace, where string, args []any, q string, limit int) (conversationMatches, error) {
	stale, err := r.staleSearchSessions(ctx, workspace, where, args)
	if err != nil {
		return conversationMatches{}, err
	}
	staleIDs := make(map[string]bool, len(stale))
	for _, s := range stale {
		staleIDs[s.ID] = true
	}

	where += " AND NOT (" + r.searchTitlePredicate(len(args)+1) + ")"
	args = append(append([]any{}, args...), "%"+escapeSearchLike(searchLower(q))+"%")
	at := "instr(LOWER(body), needle)"
	start := "max(1, match_pos - 100)"
	if r.driver == PostgreSQL {
		at = "strpos(LOWER(body), needle)"
		start = "greatest(1, match_pos - 100)"
	}
	// A separate parameter CTE lets SQLite bind the query text once and gives
	// both dialects character-based offsets for single-rune searches.
	// Add len(stale) to the SQL limit so stale indexed rows discarded below
	// cannot crowd out older freshly indexed matches.
	fetchLimit := limit + len(stale)
	query := "WITH candidates AS (SELECT " + qualifiedSessionColumns("sessions") + ", d.body, d.history_signature " +
		"FROM sessions JOIN session_search_documents d ON d.session_id=sessions.id AND d.user_id=sessions.user_id WHERE " + where + "), " +
		"term AS (SELECT CAST(" + r.bind(len(args)+1) + " AS TEXT) AS needle), matches AS (" +
		"SELECT candidates.*, " + at + " AS match_pos FROM candidates CROSS JOIN term" +
		") SELECT " + sessionColumns + ", substr(body," + start + ", length(needle) + 200), history_signature " +
		"FROM matches CROSS JOIN term WHERE match_pos > 0 ORDER BY updated_at DESC,id LIMIT " + r.bind(len(args)+2)
	rows, err := r.db.QueryContext(ctx, query, append(args, searchLower(q), fetchLimit)...)
	var out []conversationSearchRow
	capped := false
	if err == nil {
		for rows.Next() {
			var snippet, sig string
			dest := newSessionScanDest(&snippet, &sig)
			if err := rows.Scan(dest.values...); err != nil {
				rows.Close()
				return conversationMatches{}, err
			}
			session, err := dest.finish()
			if err != nil {
				rows.Close()
				return conversationMatches{}, err
			}
			if staleIDs[session.ID] {
				continue
			}
			if _, fresh := historySignatureMatches(historyPath(workspace, session), sig); fresh {
				out = append(out, conversationSearchRow{session: session, matched: SearchMatchContent, snippet: SnippetInfo{"content", MakeSearchSnippet(snippet, q)}})
				if len(out) >= limit {
					capped = true
					break
				}
			}
		}
		err = rows.Err()
		rows.Close()
	}
	if err != nil && !isMissingSearchTable(err) {
		return conversationMatches{}, err
	}
	hits, truncated, deferred := r.searchStaleConversations(ctx, workspace, stale, q)
	if len(deferred) > 0 && r.refreshSearch != nil {
		r.refreshSearch(ctx, deferred)
	}
	out = append(out, hits...)
	sort.SliceStable(out, func(i, j int) bool {
		if a, b := out[i].session.UpdatedAt, out[j].session.UpdatedAt; !a.Equal(b) {
			return a.After(b)
		}
		return out[i].session.ID < out[j].session.ID
	})
	return conversationMatches{
		rows: out, truncated: capped || truncated, stale: len(stale) > 0, deferred: len(deferred) > 0,
	}, ctx.Err()
}

func (r *Reader) searchFileRows(ctx context.Context, userID, lower, exclusions string) ([]fileSearchRow, error) {
	pattern := "%" + escapeSearchLike(lower) + "%"
	q := `SELECT ` + qualifiedSessionColumns("sessions") + `,f.path,f.name FROM sessions JOIN session_search_files f ON f.session_id=sessions.id WHERE sessions.user_id=` + r.bind(1) + ` AND f.user_id=` + r.bind(2) + ` AND (LOWER(f.name) LIKE ` + r.bind(3) + ` ESCAPE '\')` + exclusions + ` ORDER BY sessions.updated_at DESC,f.path`
	rows, e := r.db.QueryContext(ctx, q, userID, userID, pattern)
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
		out = append(out, fileSearchRow{session: s, path: path, name: name, matched: SearchMatchName})
	}
	return out, rows.Err()
}

func (r *Reader) staleSearchSessions(ctx context.Context, workspace, where string, args []any) ([]Session, error) {
	const join = " LEFT JOIN session_search_documents d ON d.session_id=sessions.id AND d.user_id=sessions.user_id"
	const order = " ORDER BY sessions.updated_at DESC,sessions.id"
	q := "SELECT " + qualifiedSessionColumns("sessions") + ",d.history_signature FROM sessions" + join + " WHERE " + where + order
	rows, e := r.db.QueryContext(ctx, q, args...)
	if isMissingSearchTable(e) {
		rows, e = r.db.QueryContext(ctx, "SELECT "+sessionColumns+",NULL FROM sessions WHERE "+where+order, args...)
	}
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Session{}
	type signatureUpdate struct {
		id, previous, current string
	}
	var updates []signatureUpdate
	for rows.Next() {
		var sig sql.NullString
		dest := newSessionScanDest(&sig)
		if err := rows.Scan(dest.values...); err != nil {
			return nil, err
		}
		session, err := dest.finish()
		if err != nil {
			return nil, err
		}
		current, matches := historySignatureMatches(historyPath(workspace, session), sig.String)
		if !sig.Valid || !matches {
			out = append(out, session)
		} else if current != sig.String {
			updates = append(updates, signatureUpdate{session.ID, sig.String, current})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	for _, update := range updates {
		// Another writer may have invalidated or rebuilt this document.
		_, _ = r.db.ExecContext(ctx, `UPDATE session_search_documents SET history_signature=`+r.bind(1)+
			` WHERE session_id=`+r.bind(2)+` AND history_signature=`+r.bind(3), update.current, update.id, update.previous)
	}
	return out, nil
}

func (r *Reader) fileIndexing(ctx context.Context, workspace, userID, exclusions string) (bool, error) {
	startupGeneration, startupReady := readSearchStartupState(workspace)
	if !startupReady {
		return true, nil
	}
	q := `SELECT ` + qualifiedSessionColumns("sessions") + `,i.indexed_at FROM sessions LEFT JOIN session_search_file_indexes i ON i.session_id=sessions.id WHERE sessions.user_id=` + r.bind(1) + exclusions + ` AND (i.session_id IS NULL OR i.indexed_at='' OR i.indexed_at LIKE 'pending:%') ORDER BY sessions.updated_at DESC,sessions.id`
	rows, err := r.db.QueryContext(ctx, q, userID)
	if err != nil {
		if isMissingSearchTable(err) {
			return true, nil
		}
		return false, err
	}
	defer rows.Close()
	var candidates []Session
	for rows.Next() {
		var indexedAt sql.NullString
		dest := newSessionScanDest(&indexedAt)
		if err := rows.Scan(dest.values...); err != nil {
			return false, err
		}
		if strings.HasPrefix(indexedAt.String, "pending:") {
			return true, nil
		}
		session, err := dest.finish()
		if err != nil {
			return false, err
		}
		candidates = append(candidates, session)
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	if err := rows.Close(); err != nil {
		return false, err
	}
	for _, session := range candidates {
		resolvedSession := session
		if r.userIDResolver != nil && sessionWorkspaceUsesUserHome(session.WorkspacePath) {
			var resolveErr error
			resolvedSession, resolveErr = ResolveSessionOwner(ctx, session, r.userIDResolver)
			if resolveErr != nil {
				return true, nil
			}
		}
		if r.userHomeProductionOnly && sessionWorkspaceUsesUserHome(resolvedSession.WorkspacePath) {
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
func historyPath(workspace string, s Session) string {
	return filepath.Join(workspace, s.ID, ".blade", "history", "session.jsonl")
}
func historySignatureMatches(path, indexed string) (string, bool) {
	st, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "missing", indexed == "missing"
		}
		return indexed, true
	}
	const signaturePrefix = "visible-v2:"
	current := fmt.Sprintf("%s%d:%d", signaturePrefix, st.Size(), st.ModTime().UnixNano())
	if indexed == current {
		return current, true
	}
	index, versioned := strings.CutPrefix(indexed, signaturePrefix)
	if !versioned {
		return "", false
	}
	parts := strings.SplitN(index, ":", 2)
	if len(parts) != 2 {
		return "", false
	}
	oldSize, err := parseInt64(parts[0])
	if err != nil || st.Size() <= oldSize {
		return "", false
	}
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	if _, err := f.Seek(oldSize, io.SeekStart); err != nil {
		return "", false
	}
	appended, err := io.ReadAll(io.LimitReader(f, SearchHistoryByteBudget+1))
	if err != nil || int64(len(appended)) > SearchHistoryByteBudget {
		return "", false
	}
	for _, line := range strings.Split(string(appended), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry map[string]any
		if json.Unmarshal([]byte(line), &entry) != nil {
			return "", false
		}
		kind, _ := entry["kind"].(string)
		if !IsDetachedAnnotation(kind) {
			return "", false
		}
	}
	return current, true
}

func parseInt64(value string) (int64, error) {
	var n int64
	_, err := fmt.Sscan(value, &n)
	return n, err
}

func (r *Reader) SetSearchRefresh(refresh func(context.Context, []string)) {
	r.refreshSearch = refresh
}

func (r *Reader) searchStaleConversations(ctx context.Context, workspace string, stale []Session, q string) ([]conversationSearchRow, bool, []string) {
	var out []conversationSearchRow
	var deferred []string
	scanned := 0
	truncated := false
	for _, candidate := range stale {
		if ctx.Err() != nil {
			break
		}
		if len(deferred) < StaleSearchCandidateCap {
			if info, err := os.Stat(historyPath(workspace, candidate)); err == nil && info.Size() > SearchHistoryByteBudget {
				deferred = append(deferred, candidate.ID)
				continue
			}
		}
		if containsSearch(candidate.Intent, q) {
			continue
		}
		if scanned == StaleSearchCandidateCap {
			truncated = true
			continue
		}
		scanned++
		snippet, tooLarge := scanHistoryForQuery(ctx, workspace, candidate.ID, q)
		if tooLarge && len(deferred) < StaleSearchCandidateCap {
			deferred = append(deferred, candidate.ID)
		}
		if snippet.Text != "" {
			out = append(out, conversationSearchRow{session: candidate, snippet: snippet, matched: SearchMatchContent})
		}
	}
	return out, truncated, deferred
}

func scanHistoryForQuery(ctx context.Context, workspace, sessionID, q string) (SnippetInfo, bool) {
	relative := filepath.Join(sessionID, ".blade", "history", "session.jsonl")
	f, err := openHistoryNoFollow(workspace, relative)
	if err != nil {
		return SnippetInfo{}, false
	}
	defer f.Close()
	if info, err := f.Stat(); err == nil && info.Size() > SearchHistoryByteBudget {
		return SnippetInfo{}, true
	}
	reader := &io.LimitedReader{R: f, N: SearchHistoryByteBudget + 1}
	var entries []map[string]any
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 64*1024), SearchHistoryMaxLineBytes)
	for scanner.Scan() {
		if ctx.Err() != nil {
			return SnippetInfo{}, false
		}
		var raw map[string]any
		if json.Unmarshal(scanner.Bytes(), &raw) == nil && raw != nil {
			entries = append(entries, raw)
		}
	}
	if scanner.Err() != nil || reader.N == 0 {
		return SnippetInfo{}, true
	}

	byID := make(map[string]map[string]any, len(entries))
	var active string
	for _, raw := range entries {
		kind, _ := raw["kind"].(string)
		if kind == "rewind_marker" {
			active, _ = raw["target_id"].(string)
			continue
		}
		switch kind {
		case "session_header", "run_start", "step_start", "step_end", "loop_started", "loop_ended", "run_end", "run_rejected", "truncate":
			continue
		}
		if IsDetachedAnnotation(kind) {
			continue
		}
		id, _ := raw["id"].(string)
		if id == "" {
			continue
		}
		byID[id] = raw
		if activate, ok := raw["activate_branch"].(bool); !ok || activate || kind == "mark_deprecated" || kind == "restore_deprecated" {
			active = id
		}
	}
	chain := make([]map[string]any, 0, len(byID))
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
	remaining := SearchMaxBodyRunes
	var body strings.Builder
	for i := len(chain) - 1; i >= 0; i-- {
		raw := chain[i]
		if raw["kind"] != "message" {
			continue
		}
		msg, _ := raw["message"].(map[string]any)
		role, _ := msg["role"].(string)
		if role != "user" && role != "assistant" {
			continue
		}
		text := extractSearchText(msg["content"])
		if content, ok := msg["content"].(string); ok && strings.HasPrefix(content, fileRefPrefix) {
			var overBudget bool
			text, overBudget = readSearchExternalText(workspace, filepath.Dir(relative), strings.TrimPrefix(content, fileRefPrefix), reader.N-1)
			if overBudget {
				return SnippetInfo{}, true
			}
			reader.N -= int64(len(text))
			text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
		}
		text = truncateSearchRunes(strings.TrimSpace(stripSystemReminders(text)), min(remaining, SearchMaxMessageRunes))
		if text == "" {
			continue
		}
		if containsSearch(text, q) {
			return SnippetInfo{role, MakeSearchSnippet(text, q)}, false
		}
		if body.Len() > 0 {
			body.WriteString("\n\n")
		}
		body.WriteString(text)
		remaining -= utf8.RuneCountInString(text) + 2
		if remaining <= 0 {
			break
		}
	}
	if containsSearch(body.String(), q) {
		return SnippetInfo{"content", MakeSearchSnippet(body.String(), q)}, false
	}
	return SnippetInfo{}, false
}

func readSearchExternalText(workspace, historyDir, name string, budget int64) (string, bool) {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\`) {
		return "", false
	}
	f, err := openHistoryNoFollow(workspace, filepath.Join(historyDir, toolResultDir, name))
	if err != nil {
		return "", false
	}
	defer f.Close()
	body, err := io.ReadAll(io.LimitReader(f, budget+1))
	if err != nil {
		return "", false
	}
	if int64(len(body)) > budget {
		return "", true
	}
	if !utf8.Valid(body) {
		return "", false
	}
	return string(body), false
}

var systemReminderSearch = regexp.MustCompile("(?is)<system-reminder>.*?(?:</system-reminder>|$)")

func stripSystemReminders(text string) string {
	return systemReminderSearch.ReplaceAllString(text, "")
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
