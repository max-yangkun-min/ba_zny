package execution

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestDesktopCommandCarriesAccessAndItsOwnTimeout(t *testing.T) {
	var calls []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call map[string]any
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Error(err)
		}
		calls = append(calls, call)
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"result":{"ok":true,"result":{"output":"done","exit_code":0}}}`))
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	d := &desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
	if err := d.EnsureRunning(context.Background()); err != nil {
		t.Fatal(err)
	}
	result, err := d.Execute(context.Background(), Command{Text: "pwd", CWD: "/workspace", Timeout: 3 * time.Second}, nil)
	if err != nil || result.Output != "done" {
		t.Fatalf("result=%#v err=%v", result, err)
	}
	if len(calls) != 3 || calls[0]["method"] != "session_runtime_fence" || calls[1]["method"] != "prepare_execution" || calls[2]["method"] != "execute_command" {
		t.Fatalf("calls=%#v", calls)
	}
	params := calls[2]["params"].(map[string]any)
	if calls[2]["timeout"] != float64(13) || params["agent_access"] != true || params["timeout_sec"] != float64(3) {
		t.Fatalf("command RPC=%#v", calls[2])
	}
}
