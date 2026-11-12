// Package replay holds the replay decision layer: the checks that decide whether
// a recorded slice still matches what the agent is about to do.
//
// These are pure functions. The execution side of replay (writing events,
// taking history locks) stays in Python; only the judgement moved here so the
// runner can compare a slice without a round trip.
package replay

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// normalizePattern mirrors the punctuation set Python strips before comparing.
//
// Whitespace is spelled out as \p{Zs} plus explicit ASCII breaks instead of \s:
// Go's \s is ASCII-only, while Python's re matches Unicode whitespace, so the
// two would disagree on NBSP and ideographic space and flip short comparisons.
var normalizePattern = regexp.MustCompile(`[\p{Zs}\t\n\r\f\v，。！？、,.!?;；:：\"'“”‘’（）()\[\]【】]+`)

// negationPrefixes gate the negation check that runs before any similarity
// score, so "不要删除" never matches "删除" no matter how close they look.
var negationPrefixes = []string{
	"不要", "不能", "不许", "别", "请勿", "勿", "禁止", "不", "no", "not",
}

// normalizeText lowercases and strips whitespace plus punctuation so that two
// renderings of the same request compare equal.
func normalizeText(value string) string {
	return pythonLower(normalizePattern.ReplaceAllString(value, ""))
}

// pythonLower applies Python's per-character lowercase mapping.
//
// strings.ToLower does full-context lowering in a few places where Python maps
// one character at a time; U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE becomes
// "i" in Go but "i" plus U+0307 in Python, which changes both the length and the
// similarity score.
func pythonLower(value string) string {
	var builder strings.Builder
	builder.Grow(len(value))
	for _, r := range value {
		if lowered, ok := pythonLowerRune(r); ok {
			builder.WriteString(lowered)
			continue
		}
		builder.WriteRune(unicode.ToLower(r))
	}
	return builder.String()
}

// pythonLowerRune covers the characters whose Python lowercase is not the simple
// Unicode mapping. Add entries here whenever a golden case shows a divergence.
func pythonLowerRune(r rune) (string, bool) {
	switch r {
	case '\u0130': // LATIN CAPITAL LETTER I WITH DOT ABOVE
		return "i\u0307", true
	}
	return "", false
}

// ExtractText reads the text out of a message content value.
//
// A string is the content itself; a list contributes only its text parts,
// joined by newlines. Anything else is stringified, which keeps ids and numbers
// comparable instead of silently empty.
func ExtractText(content any) string {
	switch value := content.(type) {
	case string:
		return strings.TrimSpace(value)
	case []any:
		parts := make([]string, 0, len(value))
		for _, item := range value {
			entry, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if text, _ := entry["type"].(string); text != "text" {
				continue
			}
			if part := strings.TrimSpace(stringify(entry["text"])); part != "" {
				parts = append(parts, part)
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n"))
	default:
		return strings.TrimSpace(stringify(content))
	}
}

// stringify renders a value the way Python's str() would for the scalar types
// that show up in message content.
func stringify(value any) string {
	switch v := value.(type) {
	case nil:
		return "None"
	case string:
		return v
	case bool:
		if v {
			return "True"
		}
		return "False"
	case float64:
		return pythonFloat(v)
	case float32:
		return pythonFloat(float64(v))
	case int:
		return strconv.Itoa(v)
	case int64:
		return strconv.FormatInt(v, 10)
	default:
		raw, err := json.Marshal(v)
		if err != nil {
			return ""
		}
		return string(raw)
	}
}

// pythonFloat renders a float the way Python's str() does: integral values keep a
// trailing ".0", which JSON encoding drops. Without this, content 1.0 and 1
// compare equal in Go but differ in Python.
func pythonFloat(value float64) string {
	rendered := strconv.FormatFloat(value, 'g', -1, 64)
	if !strings.ContainsAny(rendered, ".eE") && !math.IsInf(value, 0) && !math.IsNaN(value) {
		rendered += ".0"
	}
	// Python spells the exponent with at least two digits (1e-05, 1e+20).
	if index := strings.IndexAny(rendered, "eE"); index >= 0 {
		mantissa, exponent := rendered[:index], rendered[index+1:]
		sign := ""
		if exponent != "" && (exponent[0] == '+' || exponent[0] == '-') {
			sign, exponent = exponent[:1], exponent[1:]
		}
		for len(exponent) < 2 {
			exponent = "0" + exponent
		}
		rendered = mantissa + "e" + sign + exponent
	}
	return rendered
}

// NonTextSignature fingerprints the non-text parts, so two inputs that differ
// only by attachment do not compare as the same.
func NonTextSignature(content any) []string {
	items, ok := content.([]any)
	if !ok {
		return nil
	}
	parts := make([]string, 0, len(items))
	for _, item := range items {
		entry, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if kind, _ := entry["type"].(string); kind == "text" {
			continue
		}
		parts = append(parts, canonicalJSON(entry))
	}
	return parts
}

// canonicalJSON serialises with sorted keys and no spaces, matching Python's
// json.dumps(..., ensure_ascii=False, sort_keys=True, separators=(",", ":")).
func canonicalJSON(value any) string {
	var builder strings.Builder
	writeCanonical(&builder, value)
	return builder.String()
}

func writeCanonical(builder *strings.Builder, value any) {
	switch v := value.(type) {
	case nil:
		builder.WriteString("null")
	case bool:
		if v {
			builder.WriteString("true")
		} else {
			builder.WriteString("false")
		}
	case string:
		encoded, _ := json.Marshal(v)
		builder.Write(encoded)
	case map[string]any:
		keys := sortedKeys(v)
		builder.WriteByte('{')
		for i, key := range keys {
			if i > 0 {
				builder.WriteByte(',')
			}
			encoded, _ := json.Marshal(key)
			builder.Write(encoded)
			builder.WriteByte(':')
			writeCanonical(builder, v[key])
		}
		builder.WriteByte('}')
	case []any:
		builder.WriteByte('[')
		for i, item := range v {
			if i > 0 {
				builder.WriteByte(',')
			}
			writeCanonical(builder, item)
		}
		builder.WriteByte(']')
	default:
		encoded, err := json.Marshal(v)
		if err != nil {
			builder.WriteString("null")
			return
		}
		builder.Write(encoded)
	}
}

func sortedKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	return keys
}

// hasNegationMismatch reports whether only one side opens with a negation.
func hasNegationMismatch(left, right string) bool {
	return startsWithAny(left, negationPrefixes) != startsWithAny(right, negationPrefixes)
}

func startsWithAny(s string, prefixes []string) bool {
	for _, prefix := range prefixes {
		if strings.HasPrefix(s, prefix) {
			return true
		}
	}
	return false
}

// SameIntent reports whether two request texts express the same intent.
//
// The order matters and mirrors Python: exact equality first, then the negation
// gate, then a fuzzy ratio whose threshold depends on length.
func SameIntent(actual, expected string) bool {
	left := normalizeText(actual)
	right := normalizeText(expected)
	if left == "" || right == "" {
		return left == right
	}
	if left == right {
		return true
	}
	if hasNegationMismatch(left, right) {
		return false
	}
	ratio := similarityRatio(left, right)
	// Count characters, not bytes: Python compares len() of a str, and a Chinese
	// input is three bytes per character in Go. Using byte lengths pushes short
	// CJK requests onto the long-input threshold and makes them match too easily.
	if min(utf8.RuneCountInString(left), utf8.RuneCountInString(right)) <= 8 {
		return ratio >= 0.9
	}
	return ratio >= 0.78
}

// SameReplayInput compares a recorded input with the one being replayed: the
// attachments must match exactly, the text may differ slightly.
func SameReplayInput(actual, expected any) bool {
	if !equalSignatures(NonTextSignature(actual), NonTextSignature(expected)) {
		return false
	}
	return SameIntent(ExtractText(actual), ExtractText(expected))
}

func equalSignatures(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
