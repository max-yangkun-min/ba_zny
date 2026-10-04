package sessions

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const contentScanCandidateCap = 200
const contentScanBytesPerSession = 2 * 1024 * 1024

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
}

// SearchList preserves the title-first pagination and bounded, all-branch
// content scan of the former Python list endpoint. Global search has different
// semantics and deliberately does not share this scanner.
func (r *Reader) SearchList(ctx context.Context, workspace, query string, o ListOptions) (SessionSearchResult, error) {
	result := SessionSearchResult{Hits: []SessionSearchHit{}}
	lower := searchLower(query)
	where, args := r.sessionFilters(o)
	args = append(args, "%"+escapeSearchLike(lower)+"%")
	match := "lower(intent) LIKE " + r.bind(len(args)) + " ESCAPE '\\'"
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
	contentWhere := append(append([]string{}, where...), "NOT ("+match+")")
	rows, err = r.db.QueryContext(ctx, "SELECT "+sessionColumns+" FROM sessions WHERE "+strings.Join(contentWhere, " AND ")+" ORDER BY updated_at DESC LIMIT 201", args...)
	if err != nil {
		return result, err
	}
	var candidates []Session
	for rows.Next() {
		s, e := scanSession(rows)
		if e != nil {
			rows.Close()
			return result, e
		}
		candidates = append(candidates, s)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return result, err
	}
	result.ContentMatchTruncated = len(candidates) > contentScanCandidateCap
	if result.ContentMatchTruncated {
		candidates = candidates[:contentScanCandidateCap]
	}
	var content []SessionSearchHit
	for _, s := range candidates {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		snippet, e := scanSessionForListQuery(filepath.Join(workspace, s.ID, ".blade", "history", "session.jsonl"), lower, contentScanBytesPerSession)
		if e != nil {
			return result, e
		}
		if snippet != nil {
			content = append(content, SessionSearchHit{s, ListSearchMatch{"content", snippet}})
		}
	}
	result.Total += len(content)
	offset := max(0, o.Offset-titleTotal)
	take := max(0, o.Limit-len(result.Hits))
	if offset < len(content) {
		result.Hits = append(result.Hits, content[offset:min(len(content), offset+take)]...)
	}
	return result, nil
}

func scanSessionForListQuery(path, qLower string, byteBudget int) (*SnippetInfo, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, nil
	}
	defer file.Close()
	reader := bufio.NewReader(file)
	bytesRead := 0
	for {
		line, err := reader.ReadString('\n')
		bytesRead += len(line)
		var raw map[string]any
		decoder := json.NewDecoder(strings.NewReader(line))
		decoder.UseNumber()
		var trailing any
		if decoder.Decode(&raw) == nil && decoder.Decode(&trailing) == io.EOF {
			kind, _ := raw["kind"].(string)
			if kind == "message" || kind == "planning_summary" || kind == "compaction" {
				var content any = ""
				if value, present := raw["content"]; present {
					content = value
				}
				role := "user"
				if msg, ok := raw["message"].(map[string]any); ok {
					content = ""
					if value, present := msg["content"]; present {
						content = value
					}
					if v, ok := msg["role"].(string); ok && v != "" {
						role = v
					}
				}
				text := extractMessageText(content)
				if text != "" && strings.Contains(searchLower(text), qLower) {
					snippet := MakeSearchSnippet(text, qLower)
					if snippet != "" {
						return &SnippetInfo{role, snippet}, nil
					}
				}
			}
			if bytesRead >= byteBudget {
				return nil, nil
			}
		}
		// Python skips blank/invalid lines before applying its budget check.
		if err != nil {
			if err == io.EOF {
				return nil, nil
			}
			return nil, nil
		}
	}
}
