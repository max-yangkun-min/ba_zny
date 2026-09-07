//go:build windows

package workspace

import "testing"

func TestProtectedMetadataNameUsesWindowsCaseRules(t *testing.T) {
	for _, name := range []string{".blade", ".BLADE", ".Blade", ".blade.", ".blade "} {
		if !isProtectedMetadataName(name) {
			t.Errorf("%q should be protected on Windows", name)
		}
	}
	if isProtectedMetadataName("blade") {
		t.Fatal("non-hidden name must remain available")
	}
}
