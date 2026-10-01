package execution

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

const textPageReply = `{"content":"     3\tthird","content_chars":12,"total_lines":90000,"checksum":"the-whole-file"}`

func checkTextReadCall(t *testing.T, method any, params map[string]any) {
	t.Helper()
	if method != "read_text" || params["path"] != "/work/big.csv" || params["agent_access"] != true || params["offset"] != float64(2) || params["limit"] != float64(1) || params["max_bytes"] != nil {
		t.Fatalf("not a paged text read: method=%v params=%v", method, params)
	}
}

func TestSandboxTextReadUsesPageRPC(t *testing.T) {
	ok := true
	address := fakeDaemon(t, func(req map[string]any) []Frame {
		checkTextReadCall(t, req["method"], req["params"].(map[string]any))
		return []Frame{{ID: req["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(textPageReply)}}
	})
	client, err := Dial(context.Background(), address, "sandbox-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	page, err := (&sandbox{client: client}).ReadText(context.Background(), "/work/big.csv", 2, 1)
	if err != nil || page.TotalLines != 90000 || page.Checksum != "the-whole-file" {
		t.Fatalf("page=%+v error=%v", page, err)
	}
}

func TestDesktopTextReadUsesSameRPCWithoutWholeFileFallback(t *testing.T) {
	for _, supported := range []bool{true, false} {
		t.Run(map[bool]string{true: "supported", false: "old helper"}[supported], func(t *testing.T) {
			calls := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				var req map[string]any
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					t.Fatal(err)
				}
				checkTextReadCall(t, req["method"], req["params"].(map[string]any))
				w.Header().Set("Content-Type", "application/json")
				if supported {
					_, _ = w.Write([]byte(`{"result":{"ok":true,"result":` + textPageReply + `}}`))
				} else {
					_, _ = w.Write([]byte(`{"result":{"ok":false,"code":"unknown_method","error":"unknown method: read_text"}}`))
				}
			}))
			defer server.Close()
			api, err := serverapi.New(server.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			d := &desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
			page, err := d.ReadText(context.Background(), "/work/big.csv", 2, 1)
			if supported && (err != nil || page.TotalLines != 90000) {
				t.Fatalf("page=%+v error=%v", page, err)
			}
			if !supported && (err == nil || !strings.Contains(err.Error(), "unknown method: read_text")) {
				t.Fatalf("missing helper capability concealed: %v", err)
			}
			if calls != 1 {
				t.Fatalf("unexpected fallback calls: %d", calls)
			}
		})
	}
}
