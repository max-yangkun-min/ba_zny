package execution

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestStatRetainsCanonicalIdentityFromExistingRPC(t *testing.T) {
	const reply = `{"exists":false,"is_dir":false,"canonical_path":"/tmp/skill_data/SKILL.md"}`
	check := func(request map[string]any) {
		t.Helper()
		params := request["params"].(map[string]any)
		if request["method"] != "path_info" || params["path"] != "/tmp/alias.md" || params["agent_access"] != true || params["root"] != nil {
			t.Errorf("unexpected Stat RPC: %v", request)
		}
	}
	ok := true
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		check(request)
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(reply)}}
	})
	client, err := Dial(context.Background(), address, "sandbox-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request map[string]any
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		check(request)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"result":{"ok":true,"result":` + reply + `}}`))
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	for _, env := range []Environment{&sandbox{client: client}, &desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}} {
		info, err := env.Stat(context.Background(), "/tmp/alias.md")
		if err != nil || info.Exists || info.CanonicalPath != "/tmp/skill_data/SKILL.md" {
			t.Fatalf("Stat=%+v error=%v", info, err)
		}
	}
}
