package sessions

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func prepareModernSessionHistoryDir(t *testing.T, workspace, sessionID string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(workspace, sessionID, "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	historyRoot := filepath.Join(workspace, sessionID, ".blade", "history")
	if err := os.MkdirAll(historyRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	return historyRoot
}

func TestReadRunResultAtMatchesFullHistoryAcrossChunkBoundaries(t *testing.T) {
	workspace := t.TempDir()
	historyRoot := prepareModernSessionHistoryDir(t, workspace, "s1")

	largePadding := strings.Repeat("<div class=\"card\">&amp;payload</div>", 2600) // >90KB with JSON \u003c/\u0026 escapes
	msgBody, err := json.Marshal(map[string]any{
		"kind":         "message",
		"id":           "m-large",
		"input_run_id": "ex_running",
		"message": map[string]any{
			"role":    "assistant",
			"content": largePadding,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	lines := []string{
		`{"kind":"run_start","run_id":"ex_done","run_spec":{}}`,
		`{"kind":"run_end","run_id":"ex_done","status":"completed","output":"ok"}`,
		`{"kind":"run_start","run_id":"ex_failed","run_spec":{}}`,
		`{"kind":"run_end","run_id":"ex_failed","status":"failed","error":"boom"}`,
		`{"kind":"run_start","run_id":"ex_resumed","run_spec":{}}`,
		`{"kind":"run_end","run_id":"ex_resumed","status":"waiting_for_input"}`,
		`{"kind":"ask_user_answer","id":"ans-1","run_id":"ex_resumed","data":{"tool_call_id":"ask-1"}}`,
		`{"kind":"run_start","run_id":"ex_resumed","run_spec":{"branch_tip":"ans-1"}}`,
		`{"kind":"run_end","run_id":"ex_resumed","status":"completed","output":"after-answer"}`,
		`{"kind":"\u0072un_end","run_id":"ex_escaped","status":"completed","output":"unicode-kind"}`,
		string(msgBody),
		`{"kind":"run_start","run_id":"ex_running","run_spec":{}}`,
	}

	// Test exact alignment around 64KB chunk boundaries and optional trailing partial UTF-8.
	for _, padLen := range []int{0, 1, int(runResultChunkSize) - 37, int(runResultChunkSize), int(runResultChunkSize) + 19} {
		prefix := fmt.Sprintf(`{"kind":"message","id":"pad","message":{"role":"user","content":"%s"}}`, strings.Repeat("x", padLen))
		content := prefix + "\n" + strings.Join(lines, "\n") + "\n"
		raw := append([]byte(content), 0xe4, 0xb8) // live-writer partial UTF-8 suffix
		if err := os.WriteFile(filepath.Join(historyRoot, "session.jsonl"), raw, 0o600); err != nil {
			t.Fatal(err)
		}

		for _, tc := range []struct {
			runID      string
			wantNil    bool
			wantStatus string
			wantOutput string
		}{
			{runID: "ex_done", wantStatus: "completed", wantOutput: "ok"},
			{runID: "ex_failed", wantStatus: "failed"},
			{runID: "ex_resumed", wantStatus: "completed", wantOutput: "after-answer"},
			{runID: "ex_escaped", wantStatus: "completed", wantOutput: "unicode-kind"},
			{runID: "ex_running", wantNil: true},
			{runID: "ex_missing", wantNil: true},
		} {
			got, err := ReadRunResultAt(workspace, "s1", tc.runID)
			if err != nil {
				t.Fatalf("pad=%d run=%s err=%v", padLen, tc.runID, err)
			}
			if tc.wantNil {
				if got != nil {
					t.Fatalf("pad=%d run=%s expected nil, got %+v", padLen, tc.runID, got)
				}
				continue
			}
			if got == nil {
				t.Fatalf("pad=%d run=%s expected entry, got nil", padLen, tc.runID)
			}
			var status, output string
			_ = json.Unmarshal(got.Extra["status"], &status)
			_ = json.Unmarshal(got.Extra["output"], &output)
			if status != tc.wantStatus || (tc.wantOutput != "" && output != tc.wantOutput) {
				t.Fatalf("pad=%d run=%s got status=%q output=%q", padLen, tc.runID, status, output)
			}
		}
	}
}

func TestReadRunResultAtErrorSemantics(t *testing.T) {
	workspace := t.TempDir()
	if _, err := ReadRunResultAt(workspace, "missing", "r1"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing session err=%v, want os.ErrNotExist", err)
	}

	if err := os.MkdirAll(filepath.Join(workspace, "legacy"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRunResultAt(workspace, "legacy", "r1"); !errors.Is(err, ErrLegacySessionLayout) {
		t.Fatalf("legacy session err=%v, want ErrLegacySessionLayout", err)
	}

	historyRoot := prepareModernSessionHistoryDir(t, workspace, "corrupt")
	corrupt := append([]byte{'{', '"', 'x', '"', ':', '"', 0xff, '"', '}', '\n'}, []byte(`{"kind":"message","id":"m1"}`+"\n")...)
	if err := os.WriteFile(filepath.Join(historyRoot, "session.jsonl"), corrupt, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRunResultAt(workspace, "corrupt", "r1"); err == nil {
		t.Fatal("expected committed invalid UTF-8 error")
	}
}

func TestReadRunResultAt32MBHistoryBoundedAllocation(t *testing.T) {
	workspace := t.TempDir()
	historyRoot := prepareModernSessionHistoryDir(t, workspace, "big")

	// Build a realistic ~32MB root journal containing HTML-escaped JSON (\u003c, \u0026),
	// historical completed runs, and an active unfinished run at the tail (#4415).
	var buf bytes.Buffer
	buf.Grow(33 << 20)
	msgChunk, err := json.Marshal(map[string]any{
		"kind":         "message",
		"id":           "m",
		"input_run_id": "ex_old",
		"message": map[string]any{
			"role":    "assistant",
			"content": strings.Repeat("<p>report &amp; metrics — 财务月度经营分析摘要</p>", 180),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	buf.WriteString(`{"kind":"run_start","run_id":"ex_old","run_spec":{}}` + "\n")
	for buf.Len() < 32<<20 {
		buf.Write(msgChunk)
		buf.WriteByte('\n')
	}
	buf.WriteString(`{"kind":"run_end","run_id":"ex_old","status":"completed","output":"historical"}` + "\n")
	buf.WriteString(`{"kind":"run_start","run_id":"ex_active","run_spec":{}}` + "\n")
	buf.Write(msgChunk)
	buf.WriteByte('\n')

	if err := os.WriteFile(filepath.Join(historyRoot, "session.jsonl"), buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	// Warm up once, then measure heap bytes allocated for an unfinished run scan
	// across the entire 32MB journal AND a completed tail run lookup.
	if got, err := ReadRunResultAt(workspace, "big", "ex_active"); err != nil || got != nil {
		t.Fatalf("warmup active got=%+v err=%v", got, err)
	}

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	for i := 0; i < 5; i++ {
		got, err := ReadRunResultAt(workspace, "big", "ex_active")
		if err != nil || got != nil {
			t.Fatalf("iter=%d active got=%+v err=%v", i, got, err)
		}
	}
	runtime.ReadMemStats(&after)
	avgAllocBytes := (after.TotalAlloc - before.TotalAlloc) / 5
	// Full decode of 32MB allocates >100MB per call; chunked backward scan must stay <512KB/call.
	if avgAllocBytes > 512<<10 {
		t.Fatalf("unfinished 32MB ReadRunResultAt allocated %d bytes/call (want <= %d)", avgAllocBytes, 512<<10)
	}

	done, err := ReadRunResultAt(workspace, "big", "ex_old")
	if err != nil || done == nil {
		t.Fatalf("completed tail lookup got=%+v err=%v", done, err)
	}
}
