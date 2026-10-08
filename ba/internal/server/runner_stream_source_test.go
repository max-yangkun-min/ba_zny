package server

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
)

func TestStreamSourceRootProgressSurvivesChildScanError(t *testing.T) {
	root, path := replayFile(t, "{\"kind\":\"message\",\"id\":\"u1\",\"log_seq\":1,\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n")
	s := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
	ctx := context.Background()
	if _, err := s.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Read(ctx, 0, runnerstream.Scope{}); err != nil {
		t.Fatal(err)
	}
	children := filepath.Join(filepath.Dir(path), "subagents")
	if err := os.MkdirAll(children, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(children, 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(children, 0700)
	if _, err := os.ReadDir(children); err == nil {
		t.Skip("filesystem does not enforce directory permissions")
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString("{\"kind\":\"message\",\"id\":\"a1\",\"parent_id\":\"u1\",\"log_seq\":2,\"message\":{\"role\":\"assistant\",\"content\":\"answer\"}}\n")
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Refresh(ctx); err == nil || len(s.cache) != 0 {
		t.Fatal("child failure retained a stale root catch-up", err)
	}
	if err := os.Chmod(children, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	records, err := s.Read(ctx, 0, runnerstream.Scope{})
	if err != nil || len(records) != 2 {
		t.Fatal("retry omitted the appended root record", records, err)
	}
}

func TestStreamSourceRebuildsAppendedRewind(t *testing.T) {
	root, path := replayFile(t, "{\"kind\":\"message\",\"id\":\"u1\",\"log_seq\":1,\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n")
	s := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
	if rebuilt, err := s.Refresh(context.Background()); err != nil || rebuilt {
		t.Fatal(rebuilt, err)
	}
	before, err := s.Read(context.Background(), 0, runnerstream.Scope{})
	if err != nil || len(before) == 0 {
		t.Fatal(before, err)
	}
	if rebuilt, err := s.Refresh(context.Background()); err != nil || rebuilt {
		t.Fatal(rebuilt, err)
	}
	after, err := s.Read(context.Background(), 0, runnerstream.Scope{})
	if err != nil || len(after) == 0 || &before[0] != &after[0] {
		t.Fatal("unchanged repair discarded cached catch-up", err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString("{\"kind\":\"rewind_marker\",\"log_seq\":2,\"target_id\":\"u1\"}\n")
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	if rebuilt, err := s.Refresh(context.Background()); err != nil || !rebuilt {
		t.Fatal(rebuilt, err)
	}
	if len(s.cache) != 0 {
		t.Fatal("rewind retained old catch-up records")
	}
}
