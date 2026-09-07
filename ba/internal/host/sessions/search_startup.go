package sessions

// The Python search writer and the Go search reader are separate processes.
// This small file is their durable startup-reconciliation barrier.  It lives
// beside the workspace database so an old ``ready`` marker cannot survive a
// restart unnoticed by the Go reader.

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const searchStartupStateFile = ".search-index-startup.json"

const (
	searchStartupPending = "pending"
	searchStartupReady   = "ready"
	searchStartupError   = "error"
)

const maxSearchStartupStateBytes = 4096

type searchStartupState struct {
	State      string `json:"state"`
	Generation string `json:"generation"`
}

// readSearchStartupState returns a generation only for a complete, trusted
// ready document.  Missing, malformed, symlinked, non-regular, and non-ready
// files deliberately collapse to ready=false: a search response must fail
// closed while Python's startup reconciliation is unknown.
func readSearchStartupState(workspace string) (string, bool) {
	workspace = strings.TrimSpace(workspace)
	if workspace == "" {
		return "", false
	}
	path := filepath.Join(workspace, searchStartupStateFile)
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "", false
	}
	if info.Size() < 1 || info.Size() > maxSearchStartupStateBytes {
		return "", false
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > maxSearchStartupStateBytes {
		return "", false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var state searchStartupState
	if err := decoder.Decode(&state); err != nil {
		return "", false
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return "", false
	}
	if state.State != searchStartupReady || strings.TrimSpace(state.Generation) == "" {
		return "", false
	}
	return state.Generation, true
}

func searchStartupStateStillReady(workspace, generation string) bool {
	current, ready := readSearchStartupState(workspace)
	return ready && generation != "" && current == generation
}
