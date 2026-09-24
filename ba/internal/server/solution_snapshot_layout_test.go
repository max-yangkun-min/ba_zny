package server

import (
	"bytes"
	"log"
	"strings"
	"testing"
)

// Removed layouts (#3059) must not make an existing Solution unexportable:
// both the Solution and role manifests fall back to "default" with a warning,
// the same behavior as host/src/blade_agent/host/solutions/manifest.py.
func TestRemovedSolutionLayoutFallsBackToDefault(t *testing.T) {
	var logs bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(previous) })

	for _, removed := range []string{"blade-coa", "chat-preview", "chat-only"} {
		layout, err := normalizeSnapshotLayoutType(removed, "solution.yaml")
		if err != nil || layout != "default" {
			t.Fatalf("%s: layout=%q err=%v", removed, layout, err)
		}
		role := map[string]any{"layout_type": removed}
		if err := validateSnapshotOptionalFields(role, "roles/default/role.yaml", false); err != nil {
			t.Fatalf("%s role: %v", removed, err)
		}
		if strings.Count(logs.String(), removed) != 2 {
			t.Fatalf("%s: expected two warnings, got %q", removed, logs.String())
		}
	}
	if _, err := normalizeSnapshotLayoutType("unknown-layout", "solution.yaml"); err == nil {
		t.Fatal("unknown layout must still be rejected")
	}
}

// The Go-owned session detail reads persisted manifests through normalizedLayout;
// removed layouts must reach the frontend as "default" there too.
func TestSessionDetailLayoutNormalizesRemovedLayouts(t *testing.T) {
	for _, removed := range []string{"blade-coa", " chat-preview ", "chat-only"} {
		if got := normalizedLayout(removed); got != "default" {
			t.Fatalf("%q: got %v", removed, got)
		}
	}
	if got := normalizedLayout(" custom "); got != "custom" {
		t.Fatalf("custom: got %v", got)
	}
}
