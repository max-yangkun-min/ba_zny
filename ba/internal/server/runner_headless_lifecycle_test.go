package server

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"testing"
)

// The run is already fully persisted before subscription. Catch-up, including a
// reconnect cursor, must deliver the same structured terminal as live polling.
func TestRunnerHeadlessLateSubscriptionPreservesResult(t *testing.T) {
	for _, status := range []string{"completed", "failed", "interrupted", "waiting_for_input"} {
		for _, statusOnly := range []bool{false, true} {
			for _, after := range []uint64{0, 2} {
				t.Run(fmt.Sprintf("%s/status=%v/after=%d", status, statusOnly, after), func(t *testing.T) {
					guidance := ""
					if status == "failed" {
						guidance = "模型服务余额不足"
					}
					data := fmt.Sprintf(`{"kind":"run_start","log_seq":1,"run_id":"old","run_spec":{}}
{"kind":"run_end","log_seq":2,"run_id":"old","status":"completed","structured_result":{"answer":"old"}}
{"kind":"run_start","log_seq":3,"run_id":"mine","run_spec":{"headless":true}}
{"kind":"run_end","log_seq":4,"run_id":"mine","status":%q,"structured_result":{"answer":42,"err_msg":""},"finish_reason":"terminal_tool","output":"done","duration_ms":123,"error":%q}
`, status, guidance)
					root, path := replayFile(t, data)
					before, err := os.ReadFile(path)
					if err != nil {
						t.Fatal(err)
					}
					reader := RunnerLogReader{Workspace: root, SessionID: "s1", StatusOnly: statusOnly}
					records, err := reader.Read(context.Background(), after)
					if err != nil {
						t.Fatal(err)
					}
					var lifecycle []map[string]any
					for _, record := range records {
						for _, event := range record["events"].([]map[string]any) {
							payload := event["payload"].(map[string]any)
							if payload["chat_run_id"] == "mine" {
								lifecycle = append(lifecycle, event)
							}
						}
					}
					if len(lifecycle) != 2 || lifecycle[0]["type"] != "chat:start" || lifecycle[1]["type"] != "chat:end" {
						t.Fatalf("lifecycle=%v", lifecycle)
					}
					end := lifecycle[1]["payload"].(map[string]any)
					expectedStatus := status
					if status == "waiting_for_input" {
						expectedStatus = "paused"
					}
					if end["status"] != expectedStatus || end["finish_reason"] != "terminal_tool" || end["output"] != "done" || end["duration_ms"] != float64(123) {
						t.Fatalf("terminal fields=%v", end)
					}
					if message, _ := end["error"].(string); message != guidance {
						t.Fatalf("chat:end guidance=%q want=%q", message, guidance)
					}
					if !reflect.DeepEqual(end["result"], map[string]any{"answer": float64(42), "err_msg": ""}) {
						t.Fatalf("result=%v", end["result"])
					}
					suffix, err := reader.Read(context.Background(), 4)
					if err != nil || len(suffix) != 0 {
						t.Fatalf("repeated terminal=%v error=%v", suffix, err)
					}
					afterBytes, err := os.ReadFile(path)
					if err != nil || string(afterBytes) != string(before) {
						t.Fatalf("read modified log: %v", err)
					}
				})
			}
		}
	}
}
