package testkit

import "testing"

func TestCompareSortsObjectKeysButNotArrays(t *testing.T) {
	if err := Compare([]byte(`{"b":2,"a":[2,1]}`), []byte(`{"a":[2,1],"b":2}`)); err != nil {
		t.Fatal(err)
	}
	if err := Compare([]byte(`{"a":null}`), []byte(`{}`)); err == nil {
		t.Fatal("null and missing must differ")
	}
}

func TestCompareReportsMismatch(t *testing.T) {
	if err := Compare([]byte(`{"a":1}`), []byte(`{"a":2}`)); err == nil {
		t.Fatal("expected mismatch")
	}
}

func TestNormalizeRejectsTrailingJSON(t *testing.T) {
	if _, err := Normalize([]byte(`{"a":1}{"b":2}`)); err == nil {
		t.Fatal("expected trailing JSON to be rejected")
	}
}

func TestNormalizePreservesLargeIntegers(t *testing.T) {
	a, err := Normalize([]byte(`{"n":9007199254740993}`))
	if err != nil || string(a) != `{"n":9007199254740993}` {
		t.Fatalf("large integer was changed: %s (%v)", a, err)
	}
}

func TestNormalizeRejectsInvalidUTF8(t *testing.T) {
	if _, err := Normalize([]byte{'{', '"', 'x', '"', ':', '"', 0xff, '"', '}'}); err == nil {
		t.Fatal("expected invalid UTF-8 to be rejected")
	}
}
