package replay

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

type goldenFile struct {
	ExtractText      []goldenExtract   `json:"extractText"`
	NonTextSignature []goldenSignature `json:"nonTextSignature"`
	NormalizeText    []goldenNormalize `json:"normalizeText"`
	SameIntent       []goldenIntent    `json:"sameIntent"`
	SameReplayInput  []goldenIntent    `json:"sameReplayInput"`
}

type goldenExtract struct {
	Content any    `json:"content"`
	Text    string `json:"text"`
}

type goldenSignature struct {
	Content   any      `json:"content"`
	Signature []string `json:"signature"`
}

type goldenNormalize struct {
	Raw        string `json:"raw"`
	Normalized string `json:"normalized"`
}

type goldenIntent struct {
	Actual   any  `json:"actual"`
	Expected any  `json:"expected"`
	Same     bool `json:"same"`
}

// decodeContent rebuilds Python's exact scalar types from the tagged fixture.
// Without it every number decodes to float64 and str(1) would compare as "1.0".
func decodeContent(value any) any {
	switch v := value.(type) {
	case map[string]any:
		if raw, ok := v["__py_float__"].(string); ok {
			parsed, err := strconv.ParseFloat(raw, 64)
			if err != nil {
				panic(err)
			}
			return parsed
		}
		if raw, ok := v["__py_int__"].(string); ok {
			parsed, err := strconv.ParseInt(raw, 10, 64)
			if err != nil {
				panic(err)
			}
			return parsed
		}
		for key, item := range v {
			v[key] = decodeContent(item)
		}
		return v
	case []any:
		for i, item := range v {
			v[i] = decodeContent(item)
		}
		return v
	}
	return value
}

func loadGolden(t *testing.T) goldenFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "golden.json"))
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}
	var golden goldenFile
	if err := json.Unmarshal(raw, &golden); err != nil {
		t.Fatalf("parse golden: %v", err)
	}
	return golden
}

func TestExtractTextMatchesGolden(t *testing.T) {
	golden := loadGolden(t)
	if len(golden.ExtractText) == 0 {
		t.Fatal("golden has no extract cases")
	}
	for _, c := range golden.ExtractText {
		c.Content = decodeContent(c.Content)
		if got := ExtractText(c.Content); got != c.Text {
			t.Errorf("ExtractText(%#v) = %q, want %q", c.Content, got, c.Text)
		}
	}
}

func TestNonTextSignatureMatchesGolden(t *testing.T) {
	golden := loadGolden(t)
	if len(golden.NonTextSignature) == 0 {
		t.Fatal("golden has no signature cases")
	}
	for _, c := range golden.NonTextSignature {
		c.Content = decodeContent(c.Content)
		got := NonTextSignature(c.Content)
		if len(got) != len(c.Signature) {
			t.Errorf("NonTextSignature(%#v) = %v, want %v", c.Content, got, c.Signature)
			continue
		}
		for i := range got {
			if got[i] != c.Signature[i] {
				t.Errorf("NonTextSignature(%#v)[%d] = %q, want %q", c.Content, i, got[i], c.Signature[i])
			}
		}
	}
}

func TestNormalizeTextMatchesGolden(t *testing.T) {
	golden := loadGolden(t)
	if len(golden.NormalizeText) == 0 {
		t.Fatal("golden has no normalize cases")
	}
	for _, c := range golden.NormalizeText {
		if got := normalizeText(c.Raw); got != c.Normalized {
			t.Errorf("normalizeText(%q) = %q, want %q", c.Raw, got, c.Normalized)
		}
	}
}

func TestSameIntentMatchesGolden(t *testing.T) {
	golden := loadGolden(t)
	if len(golden.SameIntent) == 0 {
		t.Fatal("golden has no intent cases")
	}
	for _, c := range golden.SameIntent {
		actual, _ := c.Actual.(string)
		expected, _ := c.Expected.(string)
		if got := SameIntent(actual, expected); got != c.Same {
			t.Errorf("SameIntent(%q, %q) = %v, want %v", actual, expected, got, c.Same)
		}
	}
}

func TestSameReplayInputMatchesGolden(t *testing.T) {
	golden := loadGolden(t)
	if len(golden.SameReplayInput) == 0 {
		t.Fatal("golden has no replay input cases")
	}
	for _, c := range golden.SameReplayInput {
		c.Actual, c.Expected = decodeContent(c.Actual), decodeContent(c.Expected)
		if got := SameReplayInput(c.Actual, c.Expected); got != c.Same {
			t.Errorf("SameReplayInput(%#v, %#v) = %v, want %v", c.Actual, c.Expected, got, c.Same)
		}
	}
}

// The ratio itself must match difflib, not merely land on the same side of the
// thresholds; a near-miss now becomes a wrong answer after any threshold tweak.
func TestSimilarityRatioMatchesDifflib(t *testing.T) {
	cases := []struct {
		left, right string
		want        float64
	}{
		{"abc", "abd", 2.0 * 2 / 6},
		{"abcd", "bcde", 0.75},
		{"", "", 1.0},
		{"a", "bbbb", 0.0},
		{"abcdefgh", "abcdefgx", 14.0 / 16},
		{"测试用例", "测试用列", 0.75},
	}
	for _, c := range cases {
		if got := similarityRatio(c.left, c.right); got != c.want {
			t.Errorf("similarityRatio(%q, %q) = %v, want %v", c.left, c.right, got, c.want)
		}
	}
}

// Short CJK inputs must use the 0.9 threshold, not the 0.78 one. Go's len() on a
// string counts bytes, so a 4-character request is 12 "characters" and would
// otherwise be judged with the long-input rule.
func TestSameIntentCountsCharactersNotBytes(t *testing.T) {
	cases := []struct {
		actual, expected string
		same             bool
	}{
		{"禁止部署", "禁止部署吧", false},
		{"删除文件", "删除文件吧", false},
		{"查看订单", "查看单据", false},
		{"统计销量", "统计销量了", false},
		// Adding one character to a 4-character request drops the ratio to
		// 2*4/9 = 0.889, just under the short-input threshold.
		{"删除文件", "删除文件", true},
	}
	for _, c := range cases {
		if got := SameIntent(c.actual, c.expected); got != c.same {
			t.Errorf("SameIntent(%q, %q) = %v, want %v", c.actual, c.expected, got, c.same)
		}
	}
}

// Cases that only differ from Python in edge encodings. Each one silently
// flipped a replay decision before being fixed.
func TestDivergencesFromPythonAreClosed(t *testing.T) {
	// autojunk: from 200 elements on, difflib drops runes seen more than n/100+1
	// times, so this rotation scores near zero instead of near one.
	long := strings.Repeat("a", 200)
	if ratio := similarityRatio("x"+long, long+"x"); ratio > 0.01 {
		t.Errorf("autojunk not applied: ratio=%v", ratio)
	}
	if SameIntent("x"+long, long+"x") {
		t.Error("autojunk case must not compare as the same intent")
	}

	// Unicode whitespace: Go's \s is ASCII-only, Python's is not.
	for _, raw := range []string{"a\u00a0b", "a\u3000b", "a\u2009b"} {
		if got := normalizeText(raw); got != "ab" {
			t.Errorf("normalizeText(%q) = %q, want %q", raw, got, "ab")
		}
	}

	// U+0130 lowercases to two code points in Python.
	if got := normalizeText("\u0130"); got != "i\u0307" {
		t.Errorf("normalizeText(U+0130) = %q, want %q", got, "i\u0307")
	}

	// Numeric content keeps Python's str() form, including the ".0".
	if got := ExtractText(1.0); got != "1.0" {
		t.Errorf("ExtractText(1.0) = %q, want %q", got, "1.0")
	}
	if got := ExtractText(1); got != "1" {
		t.Errorf("ExtractText(1) = %q, want %q", got, "1")
	}
	if SameReplayInput(1.0, 1) {
		t.Error("1.0 and 1 must not compare as the same input")
	}
}
