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
	"sync"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
	"github.com/redis/go-redis/v9"
)

type htmlRenderEngineModel struct {
	requests []llm.Request
	platform bool
}

func (m *htmlRenderEngineModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.requests = append(m.requests, request)
	if len(m.requests) > 1 {
		return llm.Message{Role: "assistant", Content: "done"}, nil
	}
	calls := []llm.ToolCall{{ID: "render-1", Type: "function"}, {ID: "search-1", Type: "function"}}
	calls[0].Function.Name = "RenderHtml"
	calls[0].Function.Arguments = `{"description":"展示销售摘要","html":"<main>销售摘要</main>","title":" 本周销售 ","height":420}`
	if m.platform {
		calls[0].Function.Name = "lazy_tool_run"
		calls[0].Function.Arguments = `{"tool":"platform:ui/show","arguments":{"html_path":"report.html","title":"本周销售","height":420}}`
	}
	calls[1].Function.Name = "WebSearch"
	calls[1].Function.Arguments = `{"description":"查询销售资料","query":"sales"}`
	return llm.Message{Role: "assistant", ToolCalls: calls}, nil
}

// The engine must still render an admitted card when the Python platform-tool
// callback is down, without making other platform tools appear successful.
func TestRenderHtmlEngineSurvivesPlatformOutage(t *testing.T) {
	for _, tc := range []struct{ admitted, platform bool }{{true, false}, {false, false}, {true, true}, {false, true}} {
		admitted := tc.admitted
		toolName, runtimeName := "RenderHtml", "builtin:RenderHtml"
		if tc.platform {
			toolName, runtimeName = "lazy_tool_run", "lazy:run"
		}
		name := toolName + "-registered"
		if !admitted {
			name = toolName + "-absent-from-frozen-tool-names"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			var callbackMu sync.Mutex
			var callbacks []string
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/internal/runner/platform-tool" {
					t.Errorf("unexpected callback path: %s", r.URL.Path)
				}
				var call struct {
					Name string `json:"name"`
				}
				if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
					t.Error(err)
				}
				callbackMu.Lock()
				callbacks = append(callbacks, call.Name)
				callbackMu.Unlock()
				http.Error(w, "Python platform callback unavailable", http.StatusServiceUnavailable)
			}))
			defer endpoint.Close()
			api, err := serverapi.New(endpoint.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			redisServer := miniredis.RunT(t)
			client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
			t.Cleanup(func() { _ = client.Close() })
			queue := runner.Redis{Client: client}
			if err := queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			workspace := t.TempDir()
			for _, dir := range []string{".blade/history", "workspace"} {
				if err := os.MkdirAll(filepath.Join(workspace, "s1", dir), 0700); err != nil {
					t.Fatal(err)
				}
			}
			spec := serverapi.RunSpec{
				SessionID: "s1", UserID: "alice", Mode: "executing", MaxTurns: 2,
				CWD: "/workspace/project", WorkspaceRoot: "/workspace/project",
				Provider:  serverapi.Provider{Model: "test"},
				ToolNames: map[string]string{"WebSearch": "builtin:WebSearch"},
				Raw:       json.RawMessage(`{"session_id":"s1","user_id":"alice"}`),
			}
			if admitted {
				spec.ToolNames[toolName] = runtimeName
			}

			model := &htmlRenderEngineModel{platform: tc.platform}
			engine := loop.Engine{
				Redis: queue, Server: platformUIEngineServer{artifactEngineServer{spec: spec}}, Model: model,
				Workspace: workspace, RunnerID: "runner-1", UserLimit: 1,
				NewTools: func(_ context.Context, current serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (loop.Tool, error) {
					return &Dispatcher{api: api, spec: current, execution: &platformHTMLTestEnvironment{fakeEnvironment: fakeEnvironment{fileErr: os.ErrNotExist}}, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice", EffectiveMode: current.Mode}}, nil
				},
			}
			if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "html-render", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"展示销售摘要"`)}}); err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "runner-1", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claims=%v err=%v", claims, err)
			}
			if err := engine.Run(ctx, claims[0]); err != nil {
				t.Fatal(err)
			}
			callbackMu.Lock()
			gotCallbacks := append([]string(nil), callbacks...)
			callbackMu.Unlock()
			if !reflect.DeepEqual(gotCallbacks, []string{"builtin:WebSearch"}) {
				t.Errorf("RenderHtml must never call Python: %v", gotCallbacks)
			}

			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			results := map[string]map[string]any{}
			var renderID string
			var cards []sessions.Entry
			for _, entry := range history.Entries {
				if entry.Kind == "tool_ui" {
					cards = append(cards, entry)
				}
				var message map[string]any
				_ = json.Unmarshal(entry.Message, &message)
				if message["role"] == "tool" {
					id := message["tool_call_id"].(string)
					if results[id] != nil {
						t.Fatalf("duplicate durable result for %s", id)
					}
					results[id] = message
					if id == "render-1" {
						renderID = entry.ID
					}
				}
			}
			if len(results) != 2 || results["search-1"]["_error"] != true || results["search-1"]["content"] != "平台暂时不可用，请稍后重试" {
				t.Fatalf("platform failure lost or unpaired: %v", results)
			}
			if len(model.requests) != 2 {
				t.Fatalf("model did not continue after tools: %d requests", len(model.requests))
			}
			modelResults := map[string]any{}
			for _, raw := range model.requests[1].Messages {
				message, _ := raw.(map[string]any)
				if message["role"] == "tool" {
					modelResults[message["tool_call_id"].(string)] = message["content"]
				}
			}
			for id, result := range results {
				got, _ := modelResults[id].(string)
				want, _ := result["content"].(string)
				if got != want && (!strings.HasPrefix(got, "[") || !strings.HasSuffix(got, "\n"+want)) {
					t.Errorf("model result %s=%v durable=%v", id, modelResults[id], result["content"])
				}
			}
			if !admitted {
				if results["render-1"]["_error"] != true || !strings.Contains(results["render-1"]["content"].(string), "Tool '"+toolName+"' is not registered") || len(cards) != 0 {
					t.Fatalf("unregistered tool bypassed admission: result=%v cards=%v", results["render-1"], cards)
				}
				return
			}
			expectedMessage := `{"message":"已渲染 HTML。"}`
			if tc.platform {
				expectedMessage = `{"message":"已展示页面。"}`
			}
			if results["render-1"]["_error"] == true || results["render-1"]["content"] != expectedMessage {
				t.Fatalf("render result must be successful and compact: %v", results["render-1"])
			}
			if len(cards) != 1 || cards[0].ParentID != renderID || cards[0].LoopName != "root" {
				t.Fatalf("card not durably attached to render result: %v", cards)
			}
			var card struct {
				ToolCallID string         `json:"tool_call_id"`
				UI         map[string]any `json:"ui"`
			}
			if err := json.Unmarshal(cards[0].Extra["data"], &card); err != nil {
				t.Fatal(err)
			}
			html, _ := card.UI["resourceHTML"].(string)
			if card.ToolCallID != "render-1" || card.UI["target"] != "inline" || card.UI["height"] != float64(420) || card.UI["title"] != "本周销售" || !strings.Contains(html, "<main>销售摘要</main>") || (!tc.platform && strings.Count(html, `<script src="/tailwindcss.js"></script>`) != 1) {
				t.Fatalf("card contract changed: %+v", card)
			}

			reader := server.RunnerLogReader{Workspace: workspace, SessionID: "s1"}
			records, err := reader.Read(ctx, 0)
			if err != nil {
				t.Fatal(err)
			}
			var replay []projections.TurnProjection
			for _, record := range records {
				for _, event := range record["events"].([]map[string]any) {
					if event["type"] == "turn:snapshot" {
						replay = append(replay, event["payload"].(map[string]any)["turn"].(projections.TurnProjection))
					}
				}
			}
			projector, err := server.NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
				return projections.NewBuilder(projections.BuilderOptions{})
			})
			if err != nil {
				t.Fatal(err)
			}
			rest, err := projector.ProjectHistorySnapshot(context.Background(), server.HistorySnapshot{Entries: history.Entries, ActiveBranch: history.ActiveBranch, Subagents: history.Subagents}, true)
			if err != nil {
				t.Fatal(err)
			}
			for channel, turns := range map[string][]projections.TurnProjection{"reconnect": replay, "REST": rest} {
				count := 0
				for _, turn := range turns {
					for _, block := range turn.Blocks {
						if block.Type != projections.ContentToolUI {
							continue
						}
						count++
						got, _ := json.Marshal(block.Content)
						want, _ := json.Marshal(card.UI)
						if block.ToolCallID == nil || *block.ToolCallID != "render-1" || string(got) != string(want) {
							t.Errorf("%s card=%s tool=%v want=%s", channel, got, block.ToolCallID, want)
						}
					}
				}
				if count != 1 {
					t.Errorf("%s projected %d cards, want 1", channel, count)
				}
			}
		})
	}
}

type platformHTMLTestEnvironment struct{ fakeEnvironment }

func (*platformHTMLTestEnvironment) ReadWorkspaceFile(context.Context, string, string, int) ([]byte, error) {
	return []byte("<main>销售摘要</main>"), nil
}

type platformUIEngineServer struct{ artifactEngineServer }

func (s platformUIEngineServer) ValidateSession(context.Context, serverapi.Lookup) error {
	return nil
}
