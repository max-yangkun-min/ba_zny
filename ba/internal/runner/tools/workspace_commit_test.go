package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
	"github.com/redis/go-redis/v9"
)

type workspaceCommitServer struct {
	*serverapi.Client
	spec serverapi.RunSpec
	deny bool
}

func (s workspaceCommitServer) GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error) {
	return s.spec, nil
}
func (workspaceCommitServer) GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error) {
	return serverapi.ExecutionBinding{}, nil
}
func (workspaceCommitServer) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error {
	return nil
}
func (workspaceCommitServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{}, nil
}
func (workspaceCommitServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	return nil, nil
}
func (workspaceCommitServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	return "system", nil
}
func (workspaceCommitServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	return nil, nil
}
func (s workspaceCommitServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	if s.deny {
		return []json.RawMessage{json.RawMessage(`{"hooks":{"PostToolUse":[{"matcher":"^workspace:CD$","hooks":[{"command":"deny"}]}]}}`)}, nil
	}
	return nil, nil
}

type workspaceCommitEnvironment struct {
	fakeEnvironment
	root string
	deny bool
}

func (e *workspaceCommitEnvironment) ReadWorkspaceFile(_ context.Context, filename, root string, _ int) ([]byte, error) {
	e.path, e.root = filename, root
	return []byte("image"), nil
}
func (e *workspaceCommitEnvironment) Execute(_ context.Context, _ execution.Command, _ func([]byte)) (execution.CommandResult, error) {
	code := 0
	if e.deny {
		code = 2
	}
	return execution.CommandResult{ExitCode: &code, Output: "denied"}, nil
}

type workspaceCommitModel struct {
	calls   int
	afterCD func()
}

func (m *workspaceCommitModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 {
		call := llm.ToolCall{ID: "cd", Type: "function"}
		call.Function.Name, call.Function.Arguments = "CD", `{"path":"/workspace/new","copy_current_files":false}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	m.afterCD()
	if m.calls == 2 {
		call := llm.ToolCall{ID: "write", Type: "function"}
		call.Function.Name, call.Function.Arguments = "Write", `{"path":"docs/report.txt","content":"report"}`
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

func TestPermanentWorkspaceChangeUpdatesAllConsumersOnlyAfterConfirmation(t *testing.T) {
	for _, outcome := range []string{"accepted", "http-failure", "false", "missing", "post-hook-denied", "tool-rejected"} {
		t.Run(outcome, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			cache := miniredis.RunT(t)
			queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: cache.Addr()})}
			defer queue.Client.Close()
			if err := queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			workspace := t.TempDir()
			if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
				t.Fatal(err)
			}
			var primary, observer *Dispatcher
			liveReader := &server.RunnerLogReader{Workspace: workspace, SessionID: "s1"}
			commitCalls := 0
			apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch request.URL.Path {
				case "/internal/runner/platform-tool":
					if outcome == "tool-rejected" {
						_, _ = w.Write([]byte(`{"result":{"output":"invalid directory","is_error":true}}`))
						return
					}
					_, _ = w.Write([]byte(`{"result":{"output":"changed","metadata":{"workspace_change":{"to":"/workspace/new"}}},"append_records":[{"kind":"workspace_change","data":{"from":"/workspace/old","to":"/workspace/new"}}]}`))
				case "/internal/runner/commit-workspace-change":
					commitCalls++
					before, readErr := liveReader.Read(ctx, 0)
					if readErr != nil || workspaceSelectionCount(before) != 0 {
						t.Errorf("unconfirmed live workspace selection count=%d err=%v", workspaceSelectionCount(before), readErr)
					}
					if primary.cwd() != "/workspace/old" || primary.workspaceRoot() != "/workspace/old" {
						t.Error("workspace changed before server confirmation")
					}
					var payload struct {
						RecordID string `json:"record_id"`
					}
					if err := json.NewDecoder(request.Body).Decode(&payload); err != nil {
						t.Error(err)
					}
					history, err := sessions.ReadRootHistoryAt(workspace, "s1")
					if err != nil {
						t.Error(err)
						return
					}
					found := false
					for _, entry := range history.Entries {
						if entry.ID == payload.RecordID && entry.Kind == "workspace_change" {
							found = true
						}
					}
					if !found {
						t.Error("server confirmation preceded durable workspace record")
					}
					switch outcome {
					case "http-failure":
						w.WriteHeader(http.StatusConflict)
						_, _ = w.Write([]byte(`{"detail":"rejected"}`))
					case "false":
						_, _ = w.Write([]byte(`{"ok":false}`))
					case "missing":
						_, _ = w.Write([]byte(`{}`))
					default:
						_, _ = w.Write([]byte(`{"ok":true}`))
					}
				default:
					t.Errorf("unexpected query %s", request.URL.Path)
					w.WriteHeader(500)
				}
			}))
			defer apiServer.Close()
			api, err := serverapi.New(apiServer.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", CWD: "/workspace/old", WorkspaceRoot: "/workspace/old", PathNamespace: "sandbox", Mode: "executing", Provider: serverapi.Provider{Model: "test"}, MaxTurns: 4, ToolNames: map[string]string{"CD": "workspace:CD", "Write": "builtin:Write"}}
			spec.Raw, _ = json.Marshal(spec)
			env := &workspaceCommitEnvironment{deny: outcome == "post-hook-denied"}
			want := "/workspace/old"
			if outcome == "accepted" {
				want = "/workspace/new"
			}
			model := &workspaceCommitModel{afterCD: func() {
				for _, dispatcher := range []*Dispatcher{primary, observer} {
					if dispatcher.cwd() != want || dispatcher.workspaceRoot() != want || dispatcher.planPath() != want+"/PLAN.yaml" {
						t.Errorf("cwd=%s root=%s plan=%s", dispatcher.cwd(), dispatcher.workspaceRoot(), dispatcher.planPath())
					}
					metadata := dispatcher.fileChangeMetadata("docs/report.txt", dispatcher.workspaceRoot())
					if !reflect.DeepEqual(metadata["changed_paths"], []string{"docs/report.txt"}) || metadata["path"] != want+"/docs/report.txt" {
						t.Errorf("metadata=%v", metadata)
					}
					if _, err := dispatcher.ReadInputAttachment(ctx, "photo.png"); err != nil || env.root != want || env.path != want+"/photo.png" {
						t.Errorf("attachment root=%s path=%s err=%v", env.root, env.path, err)
					}
					if _, err := dispatcher.ReadInputAttachment(ctx, "../old/photo.png"); err == nil {
						t.Error("old root traversal accepted")
					}
				}
			}}
			engine := loop.Engine{Redis: queue, Server: workspaceCommitServer{Client: api, spec: spec, deny: env.deny}, Model: model, Workspace: workspace, RunnerID: "runner", UserLimit: 1,
				NewTools: func(ctx context.Context, current serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (loop.Tool, error) {
					primary = &Dispatcher{execution: env, api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, spec: current, cwdState: loop.CWDStateFromContext(ctx)}
					observer = &Dispatcher{execution: env, spec: current, cwdState: loop.CWDStateFromContext(ctx)}
					return primary, nil
				},
			}
			if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "workspace-run", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"change workspace"`)}}); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			err = engine.Run(ctx, claims[0])
			failedCommit := outcome == "http-failure" || outcome == "false" || outcome == "missing"
			if err != nil {
				t.Fatalf("run error=%v", err)
			}
			if primary == nil || observer == nil {
				t.Fatalf("run failed before opening tools: %v", err)
			}
			model.afterCD()
			wantSelections := 0
			if outcome == "accepted" {
				wantSelections = 1
			}
			for _, reader := range []*server.RunnerLogReader{liveReader, {Workspace: workspace, SessionID: "s1"}} {
				records, readErr := reader.Read(ctx, 0)
				if readErr != nil || workspaceSelectionCount(records) != wantSelections {
					t.Errorf("workspace selections=%d want=%d err=%v", workspaceSelectionCount(records), wantSelections, readErr)
				}
			}
			if (commitCalls == 0) != (outcome == "post-hook-denied" || outcome == "tool-rejected") {
				t.Fatalf("commit calls=%d", commitCalls)
			}
			if failedCommit {
				if model.calls != 1 {
					t.Fatalf("continued after unconfirmed CD: model calls=%d", model.calls)
				}
				history, readErr := sessions.ReadRootHistoryAt(workspace, "s1")
				if readErr != nil {
					t.Fatal(readErr)
				}
				failedEnd := false
				for _, entry := range history.Entries {
					if entry.Kind == "run_end" && string(entry.Extra["status"]) == `"failed"` {
						failedEnd = true
					}
					if entry.Kind == "message" && strings.Contains(string(entry.Message), `"tool_call_id":"cd"`) && strings.Contains(string(entry.Message), `"content":"changed"`) {
						t.Error("unconfirmed workspace reported as changed")
					}
				}
				if !failedEnd {
					t.Error("unconfirmed workspace change has no failed run end")
				}
			}
		})
	}
}

func workspaceSelectionCount(records []map[string]any) int {
	count := 0
	for _, record := range records {
		events, _ := record["events"].([]map[string]any)
		for _, event := range events {
			if event["type"] != "log:notification" {
				continue
			}
			payload, _ := event["payload"].(map[string]any)
			inner, _ := payload["event"].(map[string]any)
			if inner["type"] != "workspace:changed" {
				continue
			}
			data, _ := inner["payload"].(map[string]any)
			if change, _ := data["workspace_change"].(map[string]any); change != nil {
				count++
			}
		}
	}
	return count
}

func TestOrdinaryCWDUpdateCannotSelectWorkspace(t *testing.T) {
	state := loop.NewCWDState("/workspace/old", "/workspace/old")
	d := &Dispatcher{cwdState: state, spec: serverapi.RunSpec{CWD: "/workspace/old", WorkspaceRoot: "/workspace/old"}}
	state.Set("/workspace/other")
	if d.cwd() != "/workspace/other" || d.workspaceRoot() != "/workspace/old" || d.planPath() != "/workspace/old/PLAN.yaml" {
		t.Fatalf("cwd=%s root=%s plan=%s", d.cwd(), d.workspaceRoot(), d.planPath())
	}
	if _, present := d.fileChangeMetadata("report.txt", d.workspaceRoot())["changed_paths"]; present {
		t.Fatal("ordinary cwd became workspace root")
	}
}
