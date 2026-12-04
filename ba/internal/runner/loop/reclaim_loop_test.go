package loop

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestReclaimRunsOutsideTheClaimSelect keeps stale-run reclamation from being
// skipped by a non-blocking select.
//
// Reclamation used to sit in the claim loop's select with a default branch. The
// claim loop blocks for a second per pass while the reclaim ticker fires every
// five, so most passes took the default and never reclaimed. A run whose owner
// stopped heartbeating then stayed pending forever, and a second instance had no
// path to take it. The symptom is a message that is claimed but never starts.
func TestReclaimRunsOutsideTheClaimSelect(t *testing.T) {
	source, err := os.ReadFile(filepath.Join(".", "serve.go"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(source)
	index := strings.Index(text, "ClaimStale(")
	if index < 0 {
		t.Fatal("ClaimStale is no longer called from serve.go")
	}
	// The call must not be preceded by a `default:` that belongs to the same
	// select block as a ticker case.
	window := text[max(0, index-600):index]
	if strings.Contains(window, "default:") {
		t.Fatalf("ClaimStale is still inside a select with a default branch:\n%s", window)
	}
	if !strings.Contains(window, "go func()") {
		t.Fatalf("ClaimStale is not run on its own goroutine:\n%s", window)
	}
}
