package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type strictImageServer struct {
	childServer
	url string
}

func (s strictImageServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{LLMAPIBase: s.url, LLMHeaders: map[string]string{
		"x-SESSION-id": "stale", "X-EVAL-AGENT-ID": "stale", "X-user-ID": "stale",
		"SESSION_ID": "stale", "X-Trace-Chat-Run-Id": "internal-only", "X-Custom": "preserved",
	}}, nil
}
func (s strictImageServer) GetChildSpec(_ context.Context, _ serverapi.Lookup, loopName, _, _ string) (serverapi.ChildSpec, error) {
	return serverapi.ChildSpec{ContextLoopName: loopName, ContextAtoms: []serverapi.Atom{}, SystemPrompt: "child prompt", ToolNames: map[string]string{"Read": "builtin:Read"}, Tools: []json.RawMessage{json.RawMessage(`{"type":"function","function":{"name":"Read"}}`)}}, nil
}

type strictImageTool struct {
	childTool
	reads atomic.Int32
	url   string
}

func (tool *strictImageTool) ReadInputAttachment(_ context.Context, path string) ([]byte, error) {
	tool.reads.Add(1)
	if path != "chart.png" {
		return nil, fmt.Errorf("unexpected attachment %s", path)
	}
	return imageFilterPNG("chart"), nil
}
func (tool *strictImageTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	return ToolResult{Output: "visible chart", ExtraContent: []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": tool.url, "detail": "low", "source_path": "chart.png", "width": 1, "height": 1}}}}
}

// Real root admission expands the upload marker and persists its display data;
// a real child receives a tool image. Both then hit a strict HTTP provider using
// the actual streaming client, rather than inspecting an injected model input.
func TestS1StrictImageProviderAcceptsRootAndChildHistory(t *testing.T) {
	for _, input := range []string{"upload", "inline", "base64", "child", "root-tool"} {
		t.Run(input, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			var rootCalls, childCalls, images atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/chat/completions" {
					http.Error(w, "unexpected path", 404)
					return
				}
				var request struct {
					Messages []map[string]any `json:"messages"`
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
					http.Error(w, err.Error(), 400)
					return
				}
				if r.Header.Get("X-Session-ID") != "s1" || r.Header.Get("Session_id") != "s1" || r.Header.Get("X-Session-Affinity") != "s1" || r.Header.Get("X-User-ID") != "alice" || r.Header.Get("X-Eval-Session-ID") != "s1" || r.Header.Get("X-Eval-Agent-Name") != "blade_agent" || r.Header.Get("X-Eval-Call-Role") != "main" || r.Header.Get("X-Client-Request-ID") == "" || r.Header.Get("X-Custom") != "preserved" || r.Header.Get("X-Trace-Chat-Run-Id") != "" {
					t.Error("provider lost runtime attribution or leaked internal trace")
				}
				isChild := request.Messages[0]["content"] == "child prompt"
				if isChild {
					if !strings.HasPrefix(r.Header.Get("X-Eval-Agent-ID"), "agent:") || r.Header.Get("X-Eval-Parent-Agent-ID") != "main" || r.Header.Get("X-Eval-Agent-Kind") != "fork" {
						t.Error("child attribution lost")
					}
				} else if r.Header.Get("X-Eval-Agent-ID") != "main" || r.Header.Get("X-Eval-Agent-Kind") != "main" || r.Header.Get("X-Eval-Parent-Agent-ID") != "" {
					t.Error("root attribution lost")
				}
				for _, message := range request.Messages {
					if message["role"] == "tool" && message["name"] != nil {
						http.Error(w, "tool message name is history metadata", 400)
						return
					}
					parts, _ := message["content"].([]any)
					for _, raw := range parts {
						part, ok := raw.(map[string]any)
						if !ok || part["type"] != "image_url" {
							continue
						}
						if message["role"] == "tool" {
							http.Error(w, "images must be observations in a user message", 400)
							return
						}
						image, _ := part["image_url"].(map[string]any)
						for key := range image {
							if key != "url" && key != "detail" {
								t.Errorf("strict provider rejected history-only image_url field %s", key)
								http.Error(w, "unknown image_url field: "+key, 400)
								return
							}
						}
						for key := range part {
							if key != "type" && key != "image_url" {
								http.Error(w, "unknown image part field: "+key, 400)
								return
							}
						}
						url, _ := image["url"].(string)
						if !strings.HasPrefix(url, "data:image/png;base64,") {
							http.Error(w, "image was not materialized", 400)
							return
						}
						if input == "inline" && image["detail"] != "high" || input == "child" && image["detail"] != "low" {
							http.Error(w, "image detail changed", 400)
							return
						}
						images.Add(1)
					}
				}
				child := request.Messages[0]["content"] == "child prompt"
				delta := map[string]any{"content": "done"}
				if child {
					if childCalls.Add(1) == 1 {
						delta = map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": "read-image", "type": "function", "function": map[string]any{"name": "Read", "arguments": "{}"}}}}
					}
				} else if rootCalls.Add(1) == 1 {
					if input == "child" {
						delta = map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": "child-image", "type": "function", "function": map[string]any{"name": "Agent", "arguments": `{"description":"read chart","prompt":"inspect chart"}`}}}}
					} else if input == "root-tool" {
						delta = map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": "root-image", "type": "function", "function": map[string]any{"name": "Read", "arguments": `{}`}}}}
					}
				}
				data, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": delta}}})
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", data)
			}))
			defer endpoint.Close()
			service := strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL + "/v1"}
			service.spec.Provider.SupportsVision = true
			service.spec.ToolNames["Read"] = "builtin:Read"
			engine.Server, engine.Model = service, llm.New()
			tool := &strictImageTool{}
			if input == "child" || input == "root-tool" {
				asset, err := sessions.PrepareRunnerImage(workspace, "s1", imageFilterPNG("chart"))
				if err != nil {
					t.Fatal(err)
				}
				tool.url = "/api/sessions/s1/media/" + asset.AssetID
			}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			var content any = "inspect chart"
			switch input {
			case "upload":
				content = "[附件: chart.png] 已上传到工作区路径: chart.png"
			case "inline":
				content = []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": imageFilterDataURL("chart"), "detail": "high"}}}
			case "base64":
				content = []any{map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": strings.SplitN(imageFilterDataURL("chart"), ",", 2)[1]}}}
			}
			payload, _ := json.Marshal(content)
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "image-wire", Kind: "start", Input: &runner.ChatInput{Message: payload}})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if images.Load() != 1 {
				t.Fatalf("strict provider accepted %d images", images.Load())
			}
			if input == "child" && (rootCalls.Load() != 2 || childCalls.Load() != 2) {
				t.Fatalf("root=%d child=%d", rootCalls.Load(), childCalls.Load())
			}
			if input == "upload" && tool.reads.Load() != 1 {
				t.Fatalf("attachment reads=%d", tool.reads.Load())
			}
			rows := s1ChatRecords(t, workspace)
			if status := s1ChatStatus(t, rows); status != "completed" {
				t.Fatalf("status=%s", status)
			}
			retained := 0
			for _, entry := range rows {
				var message struct {
					Content []map[string]any `json:"content"`
				}
				if json.Unmarshal(entry.Message, &message) != nil {
					continue
				}
				for _, part := range message.Content {
					image, ok := part["image_url"].(map[string]any)
					if !ok {
						continue
					}
					url, _ := image["url"].(string)
					if !strings.HasPrefix(url, "/api/sessions/s1/media/") {
						t.Fatalf("history image lost media reference: %+v", image)
					}
					if (input == "upload" || input == "child") && (image["source_path"] != "chart.png" || image["width"] != float64(1) || image["height"] != float64(1)) {
						t.Fatalf("history display metadata lost: %+v", image)
					}
					if input == "inline" && image["detail"] != "high" || input == "child" && image["detail"] != "low" {
						t.Fatalf("history detail lost: %+v", image)
					}
					original, err := os.ReadFile(filepath.Join(workspace, "s1", ".blade/history/media", strings.TrimPrefix(url, "/api/sessions/s1/media/")))
					if err != nil || !bytes.Equal(original, imageFilterPNG("chart")) {
						t.Fatalf("original history image changed: %v", err)
					}
					retained++
				}
			}
			if retained != 1 {
				t.Fatalf("durable images=%d", retained)
			}
			if input == "root-tool" {
				claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "image-reload", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"continue"`)}})
				if err := engine.Run(context.Background(), claim); err != nil {
					t.Fatal(err)
				}
				if images.Load() != 2 || rootCalls.Load() != 3 {
					t.Fatalf("reloaded tool observation: images=%d requests=%d", images.Load(), rootCalls.Load())
				}
			}
		})
	}
}
