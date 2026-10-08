package socketiogateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSessionCommandsGoDirectlyToOwner(t *testing.T) {
	calls := []string{}
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.URL.Path)
		var b map[string]any
		_ = json.NewDecoder(r.Body).Decode(&b)
		if b["sid"] != "browser" {
			t.Error("sid changed")
		}
		session, _ := b["session"].(map[string]any)
		if session["user_id"] != "verified" {
			t.Error("trusted identity missing")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"generation": "owner1"})
	}))
	defer owner.Close()
	g := &Gateway{http: owner.Client(), route: func(context.Context, string) (string, error) { return owner.URL, nil }}
	p := &peer{worker: "http://fixed-worker.invalid", owners: map[string]string{}, session: map[string]any{"user_id": "verified", "auth_token": "internal-only"}}
	for _, event := range []string{"chat:send", "chat:stop", "chat:append", "chat:queue:list", "session:subscribe", "session:unsubscribe"} {
		worker, err := g.eventWorker(context.Background(), "browser", p, event, []any{map[string]any{"session_id": "s1", "user_id": "untrusted"}})
		if err != nil || worker != owner.URL {
			t.Fatalf("%s routed to %s: %v", event, worker, err)
		}
	}
	if len(calls) != 1 || calls[0] != "/api/internal/socket/attach" {
		t.Fatal(calls)
	}
	for _, event := range []string{"asr:start", "room:subscribe", "agent-board:project:subscribe"} {
		worker, err := g.eventWorker(context.Background(), "browser", p, event, []any{map[string]any{"session_id": "s1"}})
		if err != nil || worker != p.worker {
			t.Fatal(event, worker, err)
		}
	}
}
