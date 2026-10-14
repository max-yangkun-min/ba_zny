package lazytools

import (
	"encoding/json"
	"math"
	"net/url"
	"sort"
	"strings"
	"unicode"
)

// Search ranks complete tool metadata with BM25; only matches expose schemas.
func Search(sources []Source, query string, limit int) []Tool {
	type document struct {
		tool   Tool
		terms  map[string]int
		length int
		score  float64
	}
	documents := []document{}
	for _, source := range sources {
		if source.Status != "可用" {
			continue
		}
		for _, tool := range source.Tools {
			if limit > 0 && tool.Tool == strings.TrimSpace(query) {
				return []Tool{tool}
			}
			schema, _ := json.Marshal(tool.InputSchema)
			name, _ := url.PathUnescape(tool.Tool)
			terms := searchTerms(name + " " + tool.Description + " " + source.ID + " " + source.Description + " " + string(schema))
			doc := document{tool: tool, terms: map[string]int{}, length: len(terms)}
			for _, term := range terms {
				doc.terms[term]++
			}
			documents = append(documents, doc)
		}
	}
	matches := []Tool{}
	if len(documents) == 0 || limit <= 0 {
		return matches
	}
	total := 0
	for _, doc := range documents {
		total += doc.length
	}
	average := float64(total) / float64(len(documents))
	if average == 0 {
		return matches
	}
	queryTerms := searchTerms(query)
	sort.Strings(queryTerms)
	previous := ""
	for _, term := range queryTerms {
		if term == previous {
			continue
		}
		previous = term
		frequency := 0
		for _, doc := range documents {
			if doc.terms[term] > 0 {
				frequency++
			}
		}
		idf := math.Log(1 + (float64(len(documents)-frequency)+0.5)/(float64(frequency)+0.5))
		for index := range documents {
			doc := &documents[index]
			count := float64(doc.terms[term])
			if count == 0 {
				continue
			}
			norm := 1.2 * (1 - 0.75 + 0.75*float64(doc.length)/average)
			doc.score += idf * count * (1.2 + 1) / (count + norm)
		}
	}
	sort.Slice(documents, func(i, j int) bool {
		if documents[i].score == documents[j].score {
			return documents[i].tool.Tool < documents[j].tool.Tool
		}
		return documents[i].score > documents[j].score
	})
	for _, doc := range documents {
		if doc.score <= 0 || len(matches) >= limit {
			break
		}
		matches = append(matches, doc.tool)
	}
	return matches
}

// English identifiers split at camelCase boundaries; Chinese text uses bigrams
// instead of treating an entire sentence as one token.
func searchTerms(text string) []string {
	terms := []string{}
	word := []rune{}
	flush := func() {
		if len(word) > 0 {
			terms = append(terms, strings.ToLower(string(word)))
			word = word[:0]
		}
	}
	han := []rune{}
	flushHan := func() {
		if len(han) == 1 {
			terms = append(terms, string(han))
		}
		for index := 1; index < len(han); index++ {
			terms = append(terms, string(han[index-1:index+1]))
		}
		han = han[:0]
	}
	for _, char := range text {
		if unicode.Is(unicode.Han, char) {
			flush()
			han = append(han, char)
			continue
		}
		flushHan()
		if unicode.IsLetter(char) || unicode.IsDigit(char) {
			if unicode.IsUpper(char) && len(word) > 0 && unicode.IsLower(word[len(word)-1]) {
				flush()
			}
			word = append(word, char)
		} else {
			flush()
		}
	}
	flush()
	flushHan()
	return terms
}
