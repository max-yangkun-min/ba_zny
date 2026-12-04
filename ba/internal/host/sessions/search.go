package sessions

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

const (
	MaxSearchQueryLength    = 200
	MaxSearchResults        = 100
	SearchSnippetLeadRunes  = 10
	SearchSnippetTrailRunes = 50
	SearchSnippetMaxRunes   = 100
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
	rows     []conversationSearchRow
	indexing bool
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
	content, err := r.searchConversationRows(ctx, scope, []any{userID}, q, limit+1)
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
	truncated := len(items) > limit
	if len(items) > limit {
		items = items[:limit]
	}
	fileIndexing, err := r.fileIndexing(ctx, workspace, userID, exclusions)
	if err != nil {
		return SearchResult{}, err
	}
	return SearchResult{Items: items, Truncated: truncated, Indexing: content.indexing || fileIndexing}, nil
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

const (
	conversationSearchJoin  = "session_search_documents d ON d.session_id=sessions.id AND d.user_id=sessions.user_id"
	conversationSearchDirty = "(d.history_signature='' OR d.history_signature LIKE 'dirty:%')"
)

// searchConversationRows serves both public endpoints. Read completeness and
// results from the same snapshot so a concurrent publish cannot hide a match
// and simultaneously report that indexing is complete.
func (r *Reader) searchConversationRows(ctx context.Context, where string, args []any, q string, limit int) (conversationMatches, error) {
	opts := &sql.TxOptions{ReadOnly: true}
	if r.driver == PostgreSQL {
		opts.Isolation = sql.LevelRepeatableRead
	}
	tx, err := r.db.BeginTx(ctx, opts)
	if err != nil {
		return conversationMatches{}, err
	}
	defer tx.Rollback()

	var result conversationMatches
	pending := "SELECT EXISTS (SELECT 1 FROM sessions LEFT JOIN " + conversationSearchJoin + " WHERE " + where +
		" AND sessions.user_id IS NOT NULL AND sessions.user_id<>'' AND (d.session_id IS NULL OR " + conversationSearchDirty + "))"
	if err := tx.QueryRowContext(ctx, pending, args...).Scan(&result.indexing); err != nil {
		if isMissingSearchTable(err) {
			r.wakeSearchRefresh()
			return conversationMatches{indexing: true}, nil
		}
		return conversationMatches{}, err
	}

	where += " AND NOT " + conversationSearchDirty + " AND NOT (" + r.searchTitlePredicate(len(args)+1) + ")"
	needle := searchLower(q)
	args = append(append([]any{}, args...), "%"+escapeSearchLike(needle)+"%")
	at := "instr(LOWER(body), needle)"
	start := "max(1, match_pos - 100)"
	if r.driver == PostgreSQL {
		at = "strpos(LOWER(body), needle)"
		start = "greatest(1, match_pos - 100)"
	}
	// Both dialects use character offsets. Only the window around the first
	// match crosses the database boundary, including for single-rune queries.
	query := "WITH candidates AS (SELECT " + qualifiedSessionColumns("sessions") + ", d.body " +
		"FROM sessions JOIN " + conversationSearchJoin + " WHERE " + where + "), " +
		"term AS (SELECT CAST(" + r.bind(len(args)+1) + " AS TEXT) AS needle), matches AS (" +
		"SELECT candidates.*, " + at + " AS match_pos FROM candidates CROSS JOIN term" +
		") SELECT " + sessionColumns + ", substr(body," + start + ", length(needle) + 200) " +
		"FROM matches CROSS JOIN term WHERE match_pos > 0 ORDER BY updated_at DESC,id LIMIT " + r.bind(len(args)+2)
	rows, err := tx.QueryContext(ctx, query, append(args, needle, limit)...)
	if err != nil {
		return conversationMatches{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var snippet string
		dest := newSessionScanDest(&snippet)
		if err := rows.Scan(dest.values...); err != nil {
			return conversationMatches{}, err
		}
		session, err := dest.finish()
		if err != nil {
			return conversationMatches{}, err
		}
		result.rows = append(result.rows, conversationSearchRow{
			session: session, matched: SearchMatchContent, snippet: SnippetInfo{"content", MakeSearchSnippet(snippet, q)},
		})
	}
	if err := rows.Err(); err != nil {
		return conversationMatches{}, err
	}
	if err := tx.Commit(); err != nil {
		return conversationMatches{}, err
	}
	if result.indexing {
		r.wakeSearchRefresh()
	}
	return result, nil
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
func (r *Reader) SetSearchRefresh(refresh func()) {
	r.refreshSearch = refresh
}

func (r *Reader) wakeSearchRefresh() {
	if r.refreshSearch != nil {
		r.refreshSearch()
	}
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
