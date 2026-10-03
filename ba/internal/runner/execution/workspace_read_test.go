package execution

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"net/http"
	"net/http/httptest"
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
func TestDesktopAttachmentUsesExistingConfinedReadRPC(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call map[string]any
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Error(err)
		}
		checkAttachmentParams(t, call["params"].(map[string]any), `C:\work\link.png`, `C:\work`)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"result":{"ok":true,"result":{"content_base64":"b2s="}}}`))
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	d := &desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
	got, err := d.ReadWorkspaceFile(context.Background(), `C:\work\link.png`, `C:\work`, 101)
	if err != nil || string(got) != "ok" {
		t.Fatalf("read=%q err=%v", got, err)
	}
}
