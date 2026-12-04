package sessions

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func writeSearchStartupStateForTest(t testing.TB, workspace, state, generation string) {
	t.Helper()
	payload, err := json.Marshal(searchStartupState{State: state, Generation: generation})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, searchStartupStateFile), payload, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestReadSearchStartupStateFailsClosed(t *testing.T) {
	workspace := t.TempDir()
	if generation, ready := readSearchStartupState(workspace); ready || generation != "" {
		t.Fatalf("missing state accepted: generation=%q ready=%v", generation, ready)
	}
	cases := []struct {
		name       string
		state      string
		generation string
		wantReady  bool
	}{
		{name: "pending", state: searchStartupPending, generation: "g1"},
		{name: "error", state: searchStartupError, generation: "g1"},
		{name: "empty generation", state: searchStartupReady},
		{name: "unknown", state: "done", generation: "g1"},
		{name: "malformed", state: "", generation: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(workspace, searchStartupStateFile)
			var data []byte
			if tc.name == "malformed" {
				data = []byte(`{"state":`)
			} else {
				var err error
				data, err = json.Marshal(searchStartupState{State: tc.state, Generation: tc.generation})
				if err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatal(err)
			}
			generation, ready := readSearchStartupState(workspace)
			if ready != tc.wantReady || generation != "" {
				t.Fatalf("state accepted unexpectedly: generation=%q ready=%v", generation, ready)
			}
		})
	}

	writeSearchStartupStateForTest(t, workspace, searchStartupReady, "g-ready")
	if generation, ready := readSearchStartupState(workspace); !ready || generation != "g-ready" {
		t.Fatalf("ready state rejected: generation=%q ready=%v", generation, ready)
	}
	if !searchStartupStateStillReady(workspace, "g-ready") {
		t.Fatal("matching generation was not accepted")
	}
	if searchStartupStateStillReady(workspace, "old-generation") {
		t.Fatal("stale generation was accepted")
	}
}

func TestReadSearchStartupStateRejectsSymlink(t *testing.T) {
	workspace := t.TempDir()
	target := filepath.Join(workspace, "target.json")
	writeSearchStartupStateForTest(t, workspace, searchStartupReady, "g1")
	if err := os.Rename(filepath.Join(workspace, searchStartupStateFile), target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(workspace, searchStartupStateFile)); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if generation, ready := readSearchStartupState(workspace); ready || generation != "" {
		t.Fatalf("symlink state accepted: generation=%q ready=%v", generation, ready)
	}
}

func TestReadSearchStartupStateRejectsTrailingJSON(t *testing.T) {
	workspace := t.TempDir()
	path := filepath.Join(workspace, searchStartupStateFile)
	if err := os.WriteFile(path, []byte(`{"state":"ready","generation":"g1"}{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if generation, ready := readSearchStartupState(workspace); ready || generation != "" {
		t.Fatalf("trailing JSON accepted: generation=%q ready=%v", generation, ready)
	}
}
