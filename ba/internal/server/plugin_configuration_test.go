package server

import (
	"reflect"
	"sort"
	"testing"
)

func TestPersonalSecretObjectValuesAreRedacted(t *testing.T) {
	got := secretStrings(map[string]any{"tokens": []any{"secret-one", map[string]any{"value": "secret-two"}}, "count": 1})
	sort.Strings(got)
	want := []string{"1", "secret-one", "secret-two"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("secret values: %v", got)
	}
}
