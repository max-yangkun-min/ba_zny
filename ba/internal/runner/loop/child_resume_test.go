package loop

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type imageFilterChildServer struct{ childServer }

func (s imageFilterChildServer) GetChildSpec(ctx context.Context, lookup serverapi.Lookup, loopName, prompt, skill string) (serverapi.ChildSpec, error) {
	spec, err := s.childServer.GetChildSpec(ctx, lookup, loopName, prompt, skill)
	spec.ToolNames["Read"] = "builtin:Read"
	spec.ToolNames["FilterImages"] = "test:FilterImages"
	return spec, err
}

type imageFilterChildModel struct {
	parent   childModel
	calls    []llm.ToolCall
	requests [][]any
}

func (m *imageFilterChildModel) Complete(ctx context.Context, req llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	if req.Messages[0].(map[string]any)["content"] != "child prompt" {
		return m.parent.Complete(ctx, req, delta)
	}
	m.requests = append(m.requests, req.Messages)
	if index := len(m.requests) - 1; index < len(m.calls) {
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{m.calls[index]}}, nil
	}
	return llm.Message{Role: "assistant", Content: "child done"}, nil
}

func imageFilterPNG(name string) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.SetRGBA(0, 0, color.RGBA{R: name[0], A: 255})
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		panic(err)
	}
	return data.Bytes()
}
func imageFilterDataURL(name string) string {
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(imageFilterPNG(name))
}

type imageFilterChildTool struct {
	childTool
	filter func() (sessions.Entry, error)
}

func (tool imageFilterChildTool) Call(ctx context.Context, sid, name, callID string, args map[string]any) ToolResult {
	switch name {
	case "builtin:Read":
		return ToolResult{Output: "识别结果 " + callID, ExtraContent: []any{
			map[string]any{"type": "image_url", "image_url": map[string]any{"url": imageFilterDataURL(callID)}},
		}}
	case "test:FilterImages":
		record, err := tool.filter()
		if err != nil {
			return ToolResult{Output: err.Error(), IsError: true}
		}
		return ToolResult{Output: "filtered", AppendRecords: []sessions.Entry{record}}
	default:
		return tool.childTool.Call(ctx, sid, name, callID, args)
	}
}

func TestChildResumePreservesModelImageFilters(t *testing.T) {
	for _, test := range []struct {
		name, filterLoop string
		beforePause      bool
	}{
		{name: "root_before_pause", filterLoop: "root", beforePause: true},
		{name: "root_after_pause", filterLoop: "root"},
		{name: "unscoped_after_pause"},
		{name: "child_after_pause", filterLoop: "child"},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := context.Background()
			engine, queue, workspace, _ := childRunFixture(t, false)
			server := imageFilterChildServer{engine.Server.(childServer)}
			server.spec.Provider.SupportsVision = true
			engine.Server = server
			model := &imageFilterChildModel{calls: []llm.ToolCall{orderedToolCall("old", "Read", `{}`)}}
			if test.beforePause {
				model.calls = append(model.calls, orderedToolCall("filter", "FilterImages", `{}`))
			}
			model.calls = append(model.calls, orderedToolCall("question-1", "AskUserQuestion", `{}`), orderedToolCall("new", "Read", `{}`))
			engine.Model = model
			filter := func() (sessions.Entry, error) {
				history, err := sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil {
					return sessions.Entry{}, err
				}
				record, count := sessions.ChildImageFilter(history.Entries)
				if count != 1 {
					return sessions.Entry{}, fmt.Errorf("expected one existing child image, got %d", count)
				}
				record.LoopName = test.filterLoop
				if test.filterLoop == "child" {
					for _, entry := range history.Entries {
						if entry.ID == record.EntryIDs[0] {
							record.LoopName = entry.LoopName
						}
					}
				}
				return record, nil
			}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return imageFilterChildTool{filter: filter}, nil
			}
			first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
			if err := engine.Run(ctx, first); err != nil {
				t.Fatal(err)
			}
			if !test.beforePause {
				record, err := filter()
				if err != nil {
					t.Fatal(err)
				}
				writes := runner.HistoryWrites{Workspace: workspace, Queue: queue}
				if _, err := writes.Submit(ctx, "s1", "filter-images", "AppendRecord", runner.HistoryWrite{Record: record}); err != nil {
					t.Fatal(err)
				}
			}
			persistChildAnswer(t, workspace, "question-1", "yes")
			// A fresh engine must restore the filter from durable history alone.
			resumed := &Engine{Redis: queue, Server: server, Model: model, NewTools: engine.NewTools,
				Workspace: workspace, RunnerID: "runner-1", UserLimit: 2}
			second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r2", Kind: "start"})
			if err := resumed.Run(ctx, second); err != nil {
				t.Fatal(err)
			}
			if len(model.requests) != len(model.calls)+1 {
				t.Fatalf("child did not complete: requests=%d", len(model.requests))
			}
			initial, _ := json.Marshal(model.requests[1])
			if !strings.Contains(string(initial), imageFilterDataURL("old")) {
				t.Fatalf("initial request did not receive the image: %s", initial)
			}
			for _, request := range model.requests[len(model.requests)-2:] {
				raw, _ := json.Marshal(request)
				if strings.Contains(string(raw), imageFilterDataURL("old")) || !strings.Contains(string(raw), "识别结果 old") ||
					!strings.Contains(string(raw), "已移除 1") || !strings.Contains(string(raw), `"content":"yes"`) {
					t.Fatalf("resumed request lost the image filter or answer: %s", raw)
				}
			}
			last, _ := json.Marshal(model.requests[len(model.requests)-1])
			if !strings.Contains(string(last), imageFilterDataURL("new")) {
				t.Fatalf("filter removed a future image: %s", last)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			oldImages := 0
			for _, entry := range history.Entries {
				if entry.Kind == "message" && strings.Contains(string(entry.Message), `"tool_call_id":"old"`) {
					oldImages++
					asset := fmt.Sprintf("%x", sha256.Sum256(imageFilterPNG("old")))
					if !strings.Contains(string(entry.Message), "/api/sessions/s1/media/"+asset) || strings.Contains(string(entry.Message), "data:image/") {
						t.Fatalf("filter modified or inlined the durable image: %s", entry.Message)
					}
					original, err := os.ReadFile(filepath.Join(workspace, "s1", ".blade/history/media", asset))
					if err != nil || !bytes.Equal(original, imageFilterPNG("old")) {
						t.Fatalf("original image changed: %v", err)
					}
				}
			}
			if oldImages != 1 {
				t.Fatalf("durable image count=%d", oldImages)
			}
		})
	}
}
