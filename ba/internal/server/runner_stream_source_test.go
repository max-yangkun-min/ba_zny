package server

import (
	"context"
	"os"
	"testing"
)

func TestStreamSourceRebuildsAppendedRewind(t *testing.T) {
	root, path := replayFile(t, "{\"kind\":\"message\",\"id\":\"u1\",\"log_seq\":1,\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n")
	s := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
	if rebuilt, err := s.Refresh(context.Background()); err != nil || rebuilt {
		t.Fatal(rebuilt, err)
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
}
