// Package testkit loads migration fixtures and compares JSON responses.
package testkit

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"unicode/utf8"
)

// Normalize applies the fixture contract: object keys are sorted recursively,
// while arrays retain their semantic order. JSON null and missing fields are
// intentionally distinct; numbers use encoding/json's canonical formatting.
func Normalize(data []byte) ([]byte, error) {
	if !utf8.Valid(data) {
		return nil, fmt.Errorf("invalid JSON: input is not UTF-8")
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return nil, fmt.Errorf("invalid JSON: trailing data")
	}
	canonical := canonical(value)
	return json.Marshal(canonical)
}

func canonical(value any) any {
	switch v := value.(type) {
	case map[string]any:
		keys := make([]string, 0, len(v))
		for key := range v {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		out := make(map[string]any, len(v))
		for _, key := range keys {
			out[key] = canonical(v[key])
		}
		return out
	case []any:
		for i := range v {
			v[i] = canonical(v[i])
		}
		return v
	default:
		return v
	}
}

// Compare compares normalized expected and actual JSON and returns a readable
// line-oriented diff. It is safe for binary/non-UTF8 input (reported as error).
func Compare(expected, actual []byte) error {
	e, err := Normalize(expected)
	if err != nil {
		return fmt.Errorf("expected: %w", err)
	}
	a, err := Normalize(actual)
	if err != nil {
		return fmt.Errorf("actual: %w", err)
	}
	if bytes.Equal(e, a) {
		return nil
	}
	return fmt.Errorf("fixture mismatch:\n- expected: %s\n+ actual:   %s", string(e), string(a))
}

func CompareFiles(expectedPath, actualPath string) error {
	expected, err := os.ReadFile(expectedPath)
	if err != nil {
		return err
	}
	actual, err := os.ReadFile(actualPath)
	if err != nil {
		return err
	}
	return Compare(expected, actual)
}

// CanonicalString is useful to golden tests and diagnostics.
func CanonicalString(data []byte) (string, error) {
	normalized, err := Normalize(data)
	return strings.TrimSpace(string(normalized)), err
}
