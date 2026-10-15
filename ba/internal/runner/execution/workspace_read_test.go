package execution

import (
	"context"
	"encoding/json"

	"testing"
)

func checkAttachmentParams(t *testing.T, p map[string]any, path, root string) {
	t.Helper()
	if p["path"] != path || p["root"] != root || p["agent_access"] != false || p["max_bytes"] != float64(101) {
		t.Fatalf("unconfined attachment request: %v", p)
	}
}
func TestSandboxAttachmentUsesExistingConfinedReadRPC(t *testing.T) {
	ok := true
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		if request["method"] != "read_file" {
			t.Errorf("method=%v", request["method"])
		}
		checkAttachmentParams(t, request["params"].(map[string]any), "/workspace/p/link.png", "/workspace/p")
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(`{"content_base64":"b2s="}`)}}
	})
	client, err := Dial(context.Background(), address, "sandbox-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	s := &sandbox{client: client}
	got, err := s.ReadWorkspaceFile(context.Background(), "/workspace/p/link.png", "/workspace/p", 101)
	if err != nil || string(got) != "ok" {
		t.Fatalf("read=%q err=%v", got, err)
	}
	if _, err = s.ReadWorkspaceFile(context.Background(), "link.png", "", 101); err == nil {
		t.Fatal("missing root accepted")
	}
}
