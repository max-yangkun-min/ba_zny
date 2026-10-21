//go:build !windows

package daemon

import (
	"os"
	"path/filepath"
	"testing"
)

// The production TCP handler and Bash execute for real over the in-memory wire.
// Skip host login profiles: this test covers workspace handling, not shell setup.
// Container/provider selection is covered by the independent-Engine regression.
func TestTCPAnalyticsResultRequiresPreparedWorkspace(t *testing.T) {
	s, conn, reader := tcpPair(t)
	for _, prepared := range []bool{false, true} {
		cwd := filepath.Join(s.workspace, ".operations-analytics", "ops-analytics-batch")
		if prepared {
			if err := os.MkdirAll(cwd, 0700); err != nil {
				t.Fatal(err)
			}
		}
		sendTCP(t, conn, "prepare", "sandbox-secret", "prepare_execution", map[string]any{"execution_id": "analytics"})
		if frame := readTCP(t, conn, reader); frame.OK == nil || !*frame.OK {
			t.Fatalf("prepare: %+v", frame)
		}
		sendTCP(t, conn, "command", "sandbox-secret", "execute_command", map[string]any{
			"execution_id": "analytics", "cwd": cwd,
			"argv": []string{"bash", "--noprofile", "--norc", "-c", "printf '会话: []\\n' > 分析结果.yaml"}, "timeout_sec": 3,
		})
		for {
			frame := readTCP(t, conn, reader)
			if frame.Type == "output" {
				continue
			}
			if frame.OK == nil || *frame.OK != prepared {
				t.Fatalf("prepared=%v: %+v", prepared, frame)
			}
			if !prepared && frame.Code != "not_found" {
				t.Fatalf("missing cwd must fail before shell runs: %+v", frame)
			}
			if prepared {
				result, ok := frame.Result.(map[string]any)
				if !ok || result["exit_code"] != float64(0) {
					t.Fatalf("command did not succeed: %+v", frame)
				}
			}
			break
		}
		data, err := os.ReadFile(filepath.Join(cwd, "分析结果.yaml"))
		if prepared && (err != nil || string(data) != "会话: []\n") {
			t.Fatalf("submitted YAML = %q, error=%v", data, err)
		}
		if !prepared && !os.IsNotExist(err) {
			t.Fatalf("missing cwd produced a result: %q, error=%v", data, err)
		}
	}
}
