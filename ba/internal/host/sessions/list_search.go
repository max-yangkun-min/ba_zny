package sessions

import (
	"context"
	"strings"
)

type SnippetInfo struct {
	Role string `json:"role"`
	Text string `json:"text"`
}
type ListSearchMatch struct {
	Field   string       `json:"field"`
	Snippet *SnippetInfo `json:"snippet"`
}
type SessionSearchHit struct {
	Session Session
	Match   ListSearchMatch
}
type SessionSearchResult struct {
	Hits                  []SessionSearchHit
	Total                 int
	ContentMatchTruncated bool
	Indexing              bool
}

// SearchList keeps title-first pagination and shares the global content search.
func (r *Reader) SearchList(ctx context.Context, workspace, query string, o ListOptions) (SessionSearchResult, error) {
	result := SessionSearchResult{Hits: []SessionSearchHit{}}
	lower := searchLower(query)
	where, args := r.sessionFilters(o)
	args = append(args, "%"+escapeSearchLike(lower)+"%")
	match := r.searchTitlePredicate(len(args))
	titleWhere := append(append([]string{}, where...), match)
	if err := r.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM sessions WHERE "+strings.Join(titleWhere, " AND "), args...).Scan(&result.Total); err != nil {
		return result, err
	}
	titleTotal := result.Total
	titleArgs := append(append([]any{}, args...), o.Limit, o.Offset)
	rows, err := r.db.QueryContext(ctx, "SELECT "+sessionColumns+" FROM sessions WHERE "+strings.Join(titleWhere, " AND ")+" ORDER BY is_pinned DESC,pinned_at DESC,created_at DESC LIMIT "+r.bind(len(args)+1)+" OFFSET "+r.bind(len(args)+2), titleArgs...)
	if err != nil {
		return result, err
	}
	for rows.Next() {
		s, e := scanSession(rows)
		if e != nil {
			rows.Close()
			return result, e
		}
		snippet := MakeSearchSnippet(s.Intent, lower)
		var info *SnippetInfo
		if snippet != "" {
			info = &SnippetInfo{"title", snippet}
		}
		result.Hits = append(result.Hits, SessionSearchHit{s, ListSearchMatch{"title", info}})
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return result, err
	}
	exclusions, err := r.searchExclusions(ctx)
	if err != nil {
		return result, err
	}
	contentScope := strings.Join(where, " AND ") + exclusions
	matches, err := r.searchConversationRows(ctx, workspace, contentScope, args[:len(args)-1], query, StaleSearchCandidateCap+1)
	if err != nil {
		return result, err
	}
	result.ContentMatchTruncated = matches.truncated
	result.Indexing = matches.deferred
	content := matches.rows
	if len(content) > StaleSearchCandidateCap {
		content = content[:StaleSearchCandidateCap]
		result.ContentMatchTruncated = true
	}
	result.Total += len(content)
	offset := max(0, o.Offset-titleTotal)
	take := max(0, o.Limit-len(result.Hits))
	if offset < len(content) {
		for _, row := range content[offset:min(len(content), offset+take)] {
			snippet := row.snippet
			result.Hits = append(result.Hits, SessionSearchHit{row.session, ListSearchMatch{"content", &snippet}})
		}
	}
	return result, nil
}
