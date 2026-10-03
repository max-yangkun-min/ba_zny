package execution

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestSandboxCommandOutputIsBoundedAndDrained(t *testing.T) {
	const limit = 100 * 1024
	for _, tc := range []struct {
		name, final string
		streamBytes int
		truncated   bool
	}{
		{"stream only", "", limit * 4, true},
		{"authoritative final", "final", limit * 4, true},
		{"oversized final", strings.Repeat("f", limit*2), 0, true},
		{"exact boundary", "", limit, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ok := true
			address := fakeDaemon(t, func(request map[string]any) []Frame {
				id := request["id"].(string)
				if request["method"] == "execute_command" {
					params := request["params"].(map[string]any)
					if params["max_output_bytes"] != float64(limit) {
						t.Errorf("execution limit=%v, want %d", params["max_output_bytes"], limit)
					}
					var frames []Frame
					for remaining := tc.streamBytes; remaining > 0; {
						size := min(4096, remaining)
						frames = append(frames, Frame{ID: id, Type: "output", Data: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("s", size)))})
						remaining -= size
					}
					// Ignore the requested cap to exercise the runner's independent bound.
					result, _ := json.Marshal(map[string]any{"output": tc.final, "exit_code": 7, "timed_out": true})
					return append(frames, Frame{ID: id, Type: "result", OK: &ok, Result: result})
				}
				return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{}`)}}
			})
			client, err := Dial(context.Background(), address, "token")
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			var output strings.Builder
			result, err := (&sandbox{client: client}).Execute(context.Background(), Command{Text: "noisy", Timeout: time.Second}, func(data []byte) { output.Write(data) })
			if err != nil || result.ExitCode == nil || *result.ExitCode != 7 || !result.TimedOut || result.Truncated != tc.truncated {
				t.Fatalf("terminal exit=%v timed_out=%v truncated=%v err=%v", result.ExitCode, result.TimedOut, result.Truncated, err)
			}
			if output.Len() != min(tc.streamBytes, limit) || result.Output != tc.final[:min(len(tc.final), limit)] {
				t.Fatalf("retained stream=%d final=%d", output.Len(), len(result.Output))
			}
			// The connection remains usable after all excess output and the terminal frame.
			if _, err := client.Call(context.Background(), "after", "path_info", nil, nil); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestDesktopCommandBoundsFinalOutput(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call map[string]any
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Error(err)
		}
		result := map[string]any{}
		if call["method"] == "execute_command" {
			params := call["params"].(map[string]any)
			if params["max_output_bytes"] != float64(100*1024) {
				t.Errorf("execution limit=%v", params["max_output_bytes"])
			}
			result = map[string]any{"output": strings.Repeat("x", 200*1024), "exit_code": 3, "timed_out": true}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"ok": true, "result": result}})
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	d := &desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
	result, err := d.Execute(context.Background(), Command{Text: "noisy", Timeout: time.Second}, nil)
	if err != nil || len(result.Output) != 100*1024 || !result.Truncated || !result.TimedOut || result.ExitCode == nil || *result.ExitCode != 3 {
		t.Fatalf("final bytes=%d truncated=%v timed_out=%v exit=%v err=%v", len(result.Output), result.Truncated, result.TimedOut, result.ExitCode, err)
	}
}

func TestSandboxCommandStillCancelsAfterOutputLimit(t *testing.T) {
	ok := true
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		id := request["id"].(string)
		switch request["method"] {
		case "execute_command":
			return []Frame{{ID: id, Type: "output", Data: base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 200*1024)))}}
		case "cancel_execution":
			return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{"stopped":true}`)}}
		default:
			return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{}`)}}
		}
	})
	client, err := Dial(context.Background(), address, "token")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	retained := 0
	_, err = (&sandbox{client: client}).Execute(ctx, Command{Text: "noisy", Timeout: time.Second}, func(data []byte) { retained += len(data); cancel() })
	if !errors.Is(err, context.Canceled) || retained != 100*1024 {
		t.Fatalf("retained=%d err=%v", retained, err)
	}
}
