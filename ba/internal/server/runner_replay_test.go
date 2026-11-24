package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestReplayStateStartingAndStartupRecovery(t *testing.T) {
	for _, scenario := range []string{"idle_crash", "owned_replay", "ordinary_run"} {
		t.Run(scenario, func(t *testing.T) {
			c, _ := finalizationFixture(t)
			ctx := context.Background()
			if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
				t.Fatal(err)
			}
			appendFinalizationRun(t, c, "old", true)
			if err := c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			if _, err := c.DB.Exec(`UPDATE sessions SET status='running',replay_state='{"status":"replay","source_session_id":"source"}' WHERE id='s1'`); err != nil {
				t.Fatal(err)
			}
			var owned *sessions.Writer
			if scenario != "idle_crash" {
				var err error
				owned, err = sessions.OpenWriter(c.Workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer owned.Close()
				if scenario == "ordinary_run" {
					if _, err := c.DB.Exec(`UPDATE sessions SET status='completed',replay_state='{"status":"autonomous","source_session_id":"source"}' WHERE id='s1'`); err != nil {
						t.Fatal(err)
					}
					start, _ := sessions.RunStartEntry("new", json.RawMessage(`{"branch_tip":"old-assistant"}`))
					if _, err = owned.Append(ctx, start); err != nil {
						t.Fatal(err)
					}
					if _, err = owned.Append(ctx, sessions.Entry{Kind: "message", ID: "new-input", ParentID: "old-assistant", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"ordinary after replay"}`)}); err != nil {
						t.Fatal(err)
					}
				}
			}
			mux := http.NewServeMux()
			registerRunnerStateHandler(mux, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, c.Postgres)
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/state", bytes.NewBufferString(`{"session_id":"s1"}`)))
			var state struct {
				RunID  string `json:"run_id"`
				Status string `json:"status"`
				Source string `json:"source"`
			}
			if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &state) != nil {
				t.Fatalf("state: %s", response.Body.String())
			}
			if scenario == "ordinary_run" {
				if state.Source != "runner" || state.RunID != "new" {
					t.Fatalf("replay metadata overrode ordinary run: %+v", state)
				}
			} else if state.Source != "replay" || state.RunID != "replay" || state.Status != "running" {
				t.Fatalf("first replay message window: %+v", state)
			}
			if err := interruptIdleReplays(ctx, c); err != nil {
				t.Fatal(err)
			}
			var status string
			if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil {
				t.Fatal(err)
			}
			want := "running"
			if scenario == "idle_crash" {
				want = "interrupted"
			}
			if status != want {
				t.Fatalf("status=%s want=%s", status, want)
			}
			if scenario == "ordinary_run" {
				owned.Close()
				if err := interruptIdleReplays(ctx, c); err != nil {
					t.Fatal(err)
				}
				if err := c.DB.QueryRow(`SELECT status FROM sessions WHERE id='s1'`).Scan(&status); err != nil || status != "running" {
					t.Fatalf("ordinary orphan bypassed two-minute runner recovery: %s %v", status, err)
				}
			}
		})
	}
}

func TestManualCompactionStateKeepsBusinessStatusAndSeparateTicket(t *testing.T) {
	c, _ := finalizationFixture(t)
	ctx := context.Background()
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
		t.Fatal(err)
	}
	appendFinalizationRun(t, c, "chat", true)
	if err := c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(c.Workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	start, _ := sessions.RunStartEntry("manual", json.RawMessage(`{"start_reason":"manual-compaction"}`))
	if _, err = writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerRunnerStateHandler(mux, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, c.Postgres)
	read := func() map[string]any {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("POST", "/api/internal/runner/state", bytes.NewBufferString(`{"session_id":"s1"}`)))
		var result map[string]any
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil {
			t.Fatalf("state=%s", response.Body.String())
		}
		return result
	}
	result := read()
	if result["status"] != "completed" || result["run_id"] != "chat" || result["maintenance_run_id"] != "manual" {
		t.Fatalf("maintenance overwrote business state: %v", result)
	}
	end, _ := sessions.RunEndEntry("manual", sessions.RunOutcome{Status: "completed", CompactionRun: true})
	if _, err = writer.Append(ctx, end); err != nil {
		t.Fatal(err)
	}
	result = read()
	if result["maintenance_run_id"] != nil || result["run_id"] != "chat" {
		t.Fatalf("completed maintenance ticket remained active: %v", result)
	}
}
