// Package memory implements the root runner's read-only lexical recall.
package memory

import (
	"container/list"
	"context"
	"crypto/sha256"
	"database/sql"
	"math"
	"slices"
	"strings"
	"sync"
)

const cacheCapacity = 2048

type Store struct {
	db     *sql.DB
	query  string
	mu     sync.Mutex
	cache  map[documentKey]*list.Element
	recent list.List
}

func NewStore(database *sql.DB, postgres bool) *Store {
	query := candidatesSQL
	if !postgres {
		query = strings.NewReplacer("$1", "?1", "$2", "?2").Replace(query)
	}
	return &Store{db: database, query: query, cache: make(map[documentKey]*list.Element)}
}

// Each range has its own ordered candidate limit. Visibility is evaluated
// before limiting, and all fields used below come from the same read snapshot.
const candidatesSQL = `
WITH personal AS (
    SELECT 0 AS scope_order, m.id, m.type, m.content, m.topic, m.skill_name, m.created_at
    FROM memories m
    LEFT JOIN memory_user_overrides o ON o.memory_id=m.id AND o.user_id=$1
    WHERE m.record_type='memory' AND m.scope='user'
      AND m.owner=COALESCE($1, '')
      AND (m.user_id=$1 OR (m.user_id IS NULL AND CAST($1 AS TEXT) IS NULL))
      AND (CASE WHEN CAST($1 AS TEXT) IS NULL THEN m.disabled
                WHEN m.disabled IS TRUE THEN TRUE
                ELSE COALESCE(o.disabled, FALSE) END) IS FALSE
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 48
), shared AS (
    SELECT 1 AS scope_order, m.id, m.type, m.content, m.topic, m.skill_name, m.created_at
    FROM memories m
    LEFT JOIN memory_user_overrides o ON o.memory_id=m.id AND o.user_id=$1
    WHERE m.record_type='memory' AND m.scope='biz_role' AND m.owner=$2 AND $2 <> ''
      AND (CASE WHEN CAST($1 AS TEXT) IS NULL THEN m.disabled
                WHEN m.disabled IS TRUE THEN TRUE
                ELSE COALESCE(o.disabled, m.user_id IS NOT NULL AND m.user_id <> $1) END) IS FALSE
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 48
)
SELECT scope_order, id, type, content, topic, skill_name
FROM (SELECT * FROM personal UNION ALL SELECT * FROM shared) AS candidates
ORDER BY scope_order, created_at DESC, id DESC`

type candidate struct {
	id            int64
	kind, content string
	topic, skill  sql.NullString
}

type Result struct {
	Text   string  `json:"text"`
	HitIDs []int64 `json:"hit_ids"`
}

func (s *Store) Recall(ctx context.Context, user string, query string, role string, minScore float64) (Result, error) {
	ranges, err := s.candidates(ctx, user, role)
	if err != nil {
		return Result{}, err
	}
	if len(ranges[0])+len(ranges[1]) == 0 {
		return Result{}, nil
	}
	queryTerms, err := tokenize(query)
	if err != nil {
		return Result{}, err
	}
	if len(queryTerms) == 0 {
		return Result{}, nil
	}
	selected := append(s.rank(queryTerms, ranges[0], minScore), s.rank(queryTerms, ranges[1], minScore)...)
	ids := make([]int64, 0, len(selected))
	var feedback, experience []string
	for _, row := range selected {
		ids = append(ids, row.id)
		item := "- " + row.content
		if row.skill.String != "" {
			item = "- [" + row.skill.String + "] " + row.content
		}
		switch row.kind {
		case "feedback":
			feedback = append(feedback, item)
		case "experience":
			experience = append(experience, item)
		}
	}
	slices.Sort(ids)
	return Result{Text: format(feedback, experience), HitIDs: ids}, nil
}

func (s *Store) candidates(ctx context.Context, user, role string) ([2][]candidate, error) {
	var result [2][]candidate
	rows, err := s.db.QueryContext(ctx, s.query, sql.NullString{String: user, Valid: user != ""}, role)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var scope int
		var row candidate
		if err := rows.Scan(&scope, &row.id, &row.kind, &row.content, &row.topic, &row.skill); err != nil {
			return result, err
		}
		result[scope] = append(result[scope], row)
	}
	return result, rows.Err()
}

type document struct {
	terms  map[string]int
	length int
	topic  map[string]int
}

type documentKey struct {
	id             int64
	content, topic [32]byte
}

type cachedDocument struct {
	key   documentKey
	value document
}

func (s *Store) document(row candidate) document {
	key := documentKey{row.id, sha256.Sum256([]byte(row.content)), sha256.Sum256([]byte(row.topic.String))}
	s.mu.Lock()
	if entry := s.cache[key]; entry != nil {
		s.recent.MoveToFront(entry)
		value := entry.Value.(cachedDocument).value
		s.mu.Unlock()
		return value
	}
	s.mu.Unlock()

	content := row.content
	if match := conditionalNegative.FindStringSubmatch(strings.TrimSpace(content)); match != nil {
		content = match[1]
	}
	// Recall initializes the same tokenizer before ranking its candidates.
	terms, _ := tokenize(content)
	topic, _ := tokenize(row.topic.String)
	value := document{termCounts(terms), len(terms), termCounts(topic)}

	s.mu.Lock()
	defer s.mu.Unlock()
	if entry := s.cache[key]; entry != nil {
		s.recent.MoveToFront(entry)
		return entry.Value.(cachedDocument).value
	}
	s.cache[key] = s.recent.PushFront(cachedDocument{key, value})
	if s.recent.Len() > cacheCapacity {
		last := s.recent.Back()
		delete(s.cache, last.Value.(cachedDocument).key)
		s.recent.Remove(last)
	}
	return value
}

func termCounts(tokens []string) map[string]int {
	result := make(map[string]int, len(tokens))
	for _, term := range tokens {
		result[term]++
	}
	return result
}

func (s *Store) rank(query []string, rows []candidate, minScore float64) []candidate {
	if len(rows) == 0 {
		return nil
	}
	documents := make([]document, len(rows))
	unique := termCounts(query)
	frequencies := make(map[string]int, len(unique))
	total := 0
	for i, row := range rows {
		doc := s.document(row)
		documents[i] = doc
		total += doc.length
		for term := range unique {
			if doc.terms[term] != 0 {
				frequencies[term]++
			}
		}
	}
	n := float64(len(rows))
	avg := max(1, float64(total)/n)
	const k1, b = 1.5, 0.75
	type scored struct {
		index int
		score float64
	}
	ranked := make([]scored, 0, len(rows))
	for i, doc := range documents {
		overlap, single := 0, ""
		for term := range unique {
			if doc.terms[term] != 0 {
				overlap++
				single = term
			}
		}
		if overlap == 0 || (overlap == 1 && doc.topic[single] == 0) {
			continue
		}
		score := 0.0
		for _, term := range query {
			tf := float64(doc.terms[term])
			if tf == 0 {
				continue
			}
			df := float64(frequencies[term])
			idf := math.Log(1 + (n-df+0.5)/(df+0.5))
			score += idf * tf * (k1 + 1) / (tf + k1*(1-b+b*float64(doc.length)/avg))
			if len(term) >= 2 && isASCII(term) {
				score += idf
			}
		}
		if score >= minScore && 1-math.Exp(-score) >= 0.18 {
			ranked = append(ranked, scored{i, score})
		}
	}
	slices.SortStableFunc(ranked, func(a, b scored) int {
		if a.score > b.score {
			return -1
		}
		if a.score < b.score {
			return 1
		}
		return 0
	})
	selected := make([]candidate, 0, min(6, len(ranked)))
	for _, hit := range ranked[:min(6, len(ranked))] {
		selected = append(selected, rows[hit.index])
	}
	return selected
}

func format(feedback, experience []string) string {
	var sections []string
	if len(feedback) != 0 {
		sections = append(sections, "## 用户反馈\n"+strings.Join(feedback, "\n"))
	}
	if len(experience) != 0 {
		sections = append(sections, "## 试错经验\n"+strings.Join(experience, "\n"))
	}
	if len(sections) == 0 {
		return ""
	}
	return "<workspace-memory>\n以下是从过去会话中积累的经验，请在工作中参考：\n\n" +
		strings.Join(sections, "\n\n") + "\n</workspace-memory>"
}
