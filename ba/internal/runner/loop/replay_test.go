package loop

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	_ "modernc.org/sqlite"
)

func TestReplayLegacyWriteUsesConfirmedRecordedDirectory(t *testing.T) {
	const root = "/root/智能助手工作空间/source"
	change := sessions.Entry{Kind: "workspace_change", Extra: map[string]json.RawMessage{
		"requires_confirmation": json.RawMessage(`true`), "data": json.RawMessage(`{"to":"` + root + `/reports"}`),
	}}
	if recordedReplayCWD(change, root) != root {
		t.Fatal("unconfirmed change applied")
	}
	result := sessions.Entry{Kind: "message", Message: json.RawMessage(`{"role":"tool","_workspace_change":{"to":"` + root + `/reports"}}`)}
	cwd := recordedReplayCWD(result, root)
	var call llm.ToolCall
	call.Function.Name = "Write"
	call.Function.Arguments = `{"file_path":"result.txt","content":"report"}`
	if name, _, ok := recordedReplayWrite("source", cwd, call); !ok || name != "reports/result.txt" {
		t.Fatalf("restored at %q, ok=%v", name, ok)
	}
	call.Function.Arguments = `{"file_path":"../../outside.txt","content":"report"}`
	if _, _, ok := recordedReplayWrite("source", cwd, call); ok {
		t.Fatal("accepted a write outside the target workspace")
	}
}

type replayFixtureTool struct {
	result ToolResult
	calls  int
}

func (tool *replayFixtureTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	tool.calls++
	return tool.result
}

func (tool *replayFixtureTool) Close() error { return nil }

func replayTestGateway(t *testing.T, database *sql.DB) *serverapi.Client {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/internal/runner/replay-state", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			serverapi.Lookup
			Update map[string]any `json:"update"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "invalid input", http.StatusBadRequest)
			return
		}
		raw, err := sessions.ReadReplayState(r.Context(), database, false, request.SessionID, request.UserID)
		if err == nil && len(request.Update) > 0 {
			raw, err = sessions.MergeActiveReplayState(r.Context(), database, false, request.SessionID, request.UserID, request.Update)
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"replay_state": raw})
	})
	mux.HandleFunc("POST /api/internal/runner/replay-children", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			serverapi.Lookup
			SourceID string `json:"source_id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "invalid input", http.StatusBadRequest)
			return
		}
		id := sessions.ReplayChildID(request.SessionID, request.SourceID)
		if _, err := sessions.ReadReplayState(r.Context(), database, false, id, request.UserID); err != nil {
			id = ""
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"target_id": id})
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	client, err := serverapi.NewGateway(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestReplayNativePublishesDurableTurnWithoutModel(t *testing.T) {
	for _, scenario := range []string{"sandbox_files_only", "live_tools", "skip_failed_tool", "unconfirmed_tool"} {
		t.Run(scenario, func(t *testing.T) {
			mode := scenario
			if scenario != "sandbox_files_only" {
				mode = "live_tools"
			}
			engine, queue, workspace, _ := childRunFixture(t, false)
			database, err := sql.Open("sqlite", ":memory:")
			if err != nil {
				t.Fatal(err)
			}
			defer database.Close()
			database.SetMaxOpenConns(1)
			engine.Replay, engine.Model = replayTestGateway(t, database), nil
			if _, err := database.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, replay_state TEXT);
				INSERT INTO sessions VALUES ('source','alice',NULL),('s1','alice',?)`,
				`{"source_session_id":"source","status":"replay","mode":"`+mode+`","next_source_entry_id":"input","hide_failed_tools":true}`); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(workspace, "source", ".blade", "history")
			if err := os.MkdirAll(filepath.Join(workspace, "source", "workspace"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(source, 0700); err != nil {
				t.Fatal(err)
			}
			image := []byte("replay test image")
			asset, err := sessions.StoreImageAsset(workspace, "source", image)
			if err != nil {
				t.Fatal(err)
			}
			records := `{"kind":"session_header","id":"source","log_seq":1}
{"kind":"message","id":"input","log_seq":2,"message":{"role":"user","content":"play"}}
{"kind":"message","id":"failed-turn","parent_id":"input","log_seq":3,"message":{"role":"assistant","tool_calls":[{"id":"failed","function":{"name":"Read","arguments":"{}"}}]}}
{"kind":"message","id":"failed-result","parent_id":"failed-turn","log_seq":4,"message":{"role":"tool","tool_call_id":"failed","_error":true,"content":"old failure"}}
{"kind":"message","id":"tool-turn","parent_id":"failed-result","log_seq":5,"message":{"role":"assistant","tool_calls":[{"id":"read","function":{"name":"Read","arguments":"{\"file_path\":\"result.txt\"}"}}]}}
{"kind":"tool_ui","id":"card","parent_id":"tool-turn","log_seq":6,"data":{"tool_call_id":"read","ui":{"resourceHTML":"<p>recorded card</p>"}}}
{"kind":"message","id":"result","parent_id":"card","log_seq":7,"message":{"role":"tool","tool_call_id":"read","content":"old result"}}
{"kind":"message","id":"ask","parent_id":"result","log_seq":8,"message":{"role":"assistant","tool_calls":[{"id":"question","function":{"name":"AskUserQuestion","arguments":"{}"}}]}}
{"kind":"ask_user_answer","id":"selection","parent_id":"ask","log_seq":9,"data":{"tool_call_id":"question","answer":"selected"}}
{"kind":"message","id":"answer","parent_id":"selection","log_seq":10,"message":{"role":"assistant","_error":true,"_error_message":"原模型服务余额不足","content":[{"type":"text","text":"done"},{"type":"image_url","image_url":{"url":"/api/sessions/source/media/` + asset + `"}}]}}
{"kind":"message","id":"next","parent_id":"answer","log_seq":11,"message":{"role":"user","content":"next"}}
`
			if err := os.WriteFile(filepath.Join(source, "session.jsonl"), []byte(records), 0600); err != nil {
				t.Fatal(err)
			}
			server := engine.Server.(childServer)
			server.spec.ToolNames = map[string]string{"Read": "builtin:Read"}
			engine.Server = server
			tool := &replayFixtureTool{result: ToolResult{Output: "read output"}}
			switch scenario {
			case "live_tools":
				tool.result.ExtraContent = []any{map[string]any{"type": "text", "text": "additional live content"}}
				tool.result.PluginPresentation = &sessionmcp.Presentation{UI: map[string]any{"resourceHTML": "<p>live card</p>"}}
			case "skip_failed_tool":
				tool.result = ToolResult{IsError: true, Output: "private live failure"}
			case "unconfirmed_tool":
				tool.result = ToolResult{ResultUnknown: true, IsError: true, Output: "unknown"}
			}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				if mode != "live_tools" {
					t.Fatal("offline mode opened a tool dispatcher")
				}
				return tool, nil
			}
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			decision := make(chan error, 1)
			if scenario == "skip_failed_tool" {
				go func() {
					ticker := time.NewTicker(20 * time.Millisecond)
					defer ticker.Stop()
					for {
						select {
						case <-ctx.Done():
							decision <- ctx.Err()
							return
						case <-ticker.C:
						}
						raw, err := sessions.ReadReplayState(ctx, database, false, "s1", "alice")
						if err != nil {
							decision <- err
							return
						}
						var state struct {
							Failure struct{ ID string } `json:"tool_failure"`
						}
						_ = json.Unmarshal(raw, &state)
						if state.Failure.ID != "" {
							_, err := sessions.MergeReplayState(ctx, database, false, "s1", "alice",
								map[string]any{"tool_action": map[string]string{"id": state.Failure.ID, "choice": "skip"}})
							decision <- err
							return
						}
					}
				}()
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "native-replay", Kind: "start",
				Input: &runner.ChatInput{StartReason: "replay", Message: json.RawMessage(`"play"`), ClientRequestID: "request-one"}})
			if scenario == "unconfirmed_tool" {
				if err := engine.Run(ctx, claim); err == nil {
					t.Fatal("unknown result did not stop replay")
				}
				retry := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "native-replay-again", Kind: "start",
					Input: &runner.ChatInput{StartReason: "replay", Message: json.RawMessage(`"play"`), ClientRequestID: "request-two"}})
				if err := engine.Run(ctx, retry); err == nil || tool.calls != 1 {
					t.Fatalf("unknown result can be rerun: calls=%d err=%v", tool.calls, err)
				}
				return
			}
			if err := engine.Run(ctx, claim); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			branch := history.ActiveBranchEntries()
			visible := make([]sessions.Entry, 0, len(branch))
			var card sessions.Entry
			for _, entry := range branch {
				if entry.Kind == "tool_ui" {
					card = entry
				}
				if entry.Kind == "ask_user_answer" || (entry.Kind == "message" && string(entry.Extra["input_run_id"]) == `"native-replay"`) {
					visible = append(visible, entry)
				}
			}
			wantOutput, wantCalls := "old result", 0
			if mode == "live_tools" {
				wantOutput, wantCalls = "read output", 1
			}
			if scenario == "skip_failed_tool" {
				if err := <-decision; err != nil {
					t.Fatal(err)
				}
				wantOutput = "old result"
				var modelResult string
				for _, raw := range modelHistory(branch) {
					message := raw.(map[string]any)
					if message["role"] == "tool" && message["tool_call_id"] == "read" {
						modelResult = contentText(message["content"])
					}
				}
				if len(visible) < 3 || !strings.Contains(string(visible[2].Message), `"replayed_fallback":true`) ||
					!strings.Contains(modelResult, "没有确认本次工具执行成功") {
					t.Fatalf("fallback misrepresented: model=%q result=%s", modelResult, visible[2].Message)
				}
			}
			if len(visible) != 6 || !strings.Contains(string(visible[2].Message), wantOutput) || tool.calls != wantCalls {
				t.Fatalf("wrong branch or tool calls: entries=%v calls=%d", visible, tool.calls)
			}
			if visible[4].Kind != "ask_user_answer" || !strings.Contains(string(visible[4].Extra["data"]), `"tool_call_id":"question"`) {
				t.Fatalf("recorded answer lost: %+v", visible[4])
			}
			if !strings.Contains(string(visible[5].Message), `"_error_message":"原模型服务余额不足"`) {
				t.Fatalf("recorded failure guidance lost: %s", visible[5].Message)
			}
			if !strings.Contains(string(visible[5].Message), "/api/sessions/s1/media/"+asset) {
				t.Fatalf("image not rebound: %s", visible[5].Message)
			}
			if copied, err := os.ReadFile(filepath.Join(workspace, "s1", ".blade", "history", "media", asset)); err != nil || string(copied) != string(image) {
				t.Fatalf("image not copied: %q, %v", copied, err)
			}
			wantCard := "recorded card"
			if scenario == "live_tools" {
				wantCard = "live card"
				if !strings.Contains(string(visible[2].Message), "additional live content") {
					t.Fatalf("live rich content missing: %s", visible[2].Message)
				}
			}
			if card.ID == "" || !strings.Contains(string(card.Extra["data"]), wantCard) {
				t.Fatalf("wrong tool card: %+v", card)
			}
			for index := 1; index < len(visible); index++ {
				parent := visible[index].ParentID
				if parent == card.ID {
					parent = card.ParentID
				}
				if parent != visible[index-1].ID {
					t.Fatalf("broken branch at %d: %+v", index, visible[index])
				}
			}
			raw, err := sessions.ReadReplayState(ctx, database, false, "s1", "alice")
			if err != nil || !strings.Contains(string(raw), `"next_source_entry_id":"next"`) {
				t.Fatalf("cursor did not advance: %s %v", raw, err)
			}
		})
	}
}

func TestReplayChildShowsOnlyCausalPrefix(t *testing.T) {
	engine, _, workspace, _ := childRunFixture(t, false)
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	engine.Replay = replayTestGateway(t, database)
	ctx := context.Background()
	const sourceID = "child-source"
	lookup := serverapi.Lookup{SessionID: "s1", UserID: "alice"}
	targetID := sessions.ReplayChildID(lookup.SessionID, sourceID)
	if _, err := database.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, replay_state TEXT)`); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{sourceID, targetID} {
		if err := os.MkdirAll(filepath.Join(workspace, id, ".blade", "history"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(workspace, id, "workspace"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	const journal = `{"kind":"session_header","id":"child-source","log_seq":1}
{"kind":"message","id":"first","log_seq":2,"message":{"role":"assistant","content":"first output"}}
{"kind":"run_end","log_seq":3,"run_id":"first-run"}
{"kind":"message","id":"future","parent_id":"first","log_seq":4,"message":{"role":"assistant","content":"future output"}}
{"kind":"run_end","log_seq":5,"run_id":"next-run"}
`
	sourceLog := filepath.Join(workspace, sourceID, ".blade", "history", "session.jsonl")
	if err := os.WriteFile(sourceLog, []byte(journal), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.projectReplayChild(ctx, lookup, workspace, sourceID, "first-run"); err != nil {
		t.Fatal(err)
	}
	targetLog := filepath.Join(workspace, targetID, ".blade", "history", "session.jsonl")
	if _, err := os.Stat(targetLog); !os.IsNotExist(err) {
		t.Fatalf("unspawned child published history: %v", err)
	}
	if _, err := database.Exec(`INSERT INTO sessions VALUES (?, 'alice', NULL)`, targetID); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := engine.projectReplayChild(ctx, lookup, workspace, sourceID, "first-run"); err != nil {
			t.Fatal(err)
		}
	}
	history, err := sessions.ReadRootHistoryAt(workspace, targetID)
	if err != nil || len(history.Entries) != 1 || history.ActiveBranch != "first" {
		t.Fatalf("first causal prefix: %+v %v", history, err)
	}
	if _, err := engine.projectReplayChild(ctx, lookup, workspace, sourceID, "next-run"); err != nil {
		t.Fatal(err)
	}
	history, err = sessions.ReadRootHistoryAt(workspace, targetID)
	if err != nil || len(history.Entries) != 2 || history.ActiveBranch != "future" || history.Entries[1].ParentID != "first" {
		t.Fatalf("next causal prefix: %+v %v", history, err)
	}
}
