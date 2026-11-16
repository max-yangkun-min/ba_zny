package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
	"github.com/redis/go-redis/v9"
)

type queryServer struct {
	*serverapi.Client
	spec serverapi.RunSpec
}

func (s queryServer) GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error) {
	return s.spec, nil
}
func (s queryServer) ValidateSession(context.Context, serverapi.Lookup) error {
	return nil
}
func (s queryServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{LLMAPIBase: "http://unused-model"}, nil
}
func (s queryServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	return map[string]string{}, nil
}
func (s queryServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return nil, nil
}

type recordingModel struct {
	output        string
	prompt        string
	child         bool
	pauseChild    bool
	calls         int
	messages      []any
	childMessages []any
	tools         []any
	childTools    []any
	model         string
	thinking      map[string]any
	headless      bool
}

func (m *recordingModel) Complete(_ context.Context, request llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 {
		m.messages = request.Messages
		m.tools = request.Tools
		m.model, m.thinking = request.Model, request.ThinkingParams
		if m.headless {
			call := llm.ToolCall{ID: "submit-fixture", Type: "function"}
			call.Function.Name, call.Function.Arguments = "submit_result", `{"result":"done","description":"done","err_msg":""}`
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
		}
		if m.child {
			call := llm.ToolCall{ID: "fork-fixture", Type: "function"}
			call.Function.Name = "Agent"
			args, _ := json.Marshal(map[string]string{"description": "child fixture", "prompt": m.prompt})
			call.Function.Arguments = string(args)
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
		}
	} else if m.child && m.calls == 2 {
		m.childMessages = request.Messages
		m.childTools = request.Tools
		if m.pauseChild {
			call := llm.ToolCall{ID: "ask-fixture", Type: "function"}
			call.Function.Name, call.Function.Arguments = "AskUserQuestion", `{"questions":[]}`
			return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
		}
	} else if !m.child || m.calls > 3 {
		return llm.Message{}, fmt.Errorf("unexpected model call %d", m.calls)
	}
	return llm.Message{Role: "assistant", Content: m.output}, nil
}

type noTools struct{ inputRoot, cwd string }

func (noTools) Call(_ context.Context, _ string, name, id string, args map[string]any) loop.ToolResult {
	if name == "headless:submit_result" {
		return loop.ToolResult{Output: "submitted", Terminal: args}
	}
	if name == "builtin:AskUserQuestion" {
		return loop.ToolResult{Output: "waiting", Pause: map[string]any{"name": name, "tool_call_id": id, "arguments": args}}
	}
	panic("unexpected tool call: " + name)
}
func (n noTools) ReadInputAttachment(_ context.Context, path string) ([]byte, error) {
	if filepath.IsAbs(path) {
		relative, err := filepath.Rel(n.cwd, path)
		if err != nil {
			return nil, err
		}
		path = relative
	}
	root, err := os.OpenRoot(n.inputRoot)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	file, err := root.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 10*1024*1024+1))
	if len(data) > 10*1024*1024 {
		return nil, fmt.Errorf("fixture attachment exceeds size limit")
	}
	return data, err
}

func (noTools) Close() error { return nil }

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	var input struct {
		Workspace, QueryURL, Key, SessionID, UserID, RunID, Output, InputWorkspace string
		Message                                                                    json.RawMessage
		Spec                                                                       json.RawMessage
		Input                                                                      *runner.ChatInput
		Child                                                                      bool
		PauseChild                                                                 bool
		HistoryAction, Target                                                      string
		Records                                                                    []sessions.Entry
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	if input.HistoryAction != "" {
		writer, err := sessions.OpenWriter(input.Workspace, input.SessionID, nil)
		if err != nil {
			return err
		}
		defer writer.Close()
		ctx := context.Background()
		switch input.HistoryAction {
		case "truncate":
			_, err = writer.TruncateTo(ctx, input.Target)
		case "select":
			_, err = writer.Append(ctx, sessions.Entry{Kind: "rewind_marker", TargetID: input.Target})
		case "append":
			for _, entry := range input.Records {
				if _, err = writer.Append(ctx, entry); err != nil {
					break
				}
			}
		default:
			return fmt.Errorf("unknown history action %q", input.HistoryAction)
		}
		return err
	}
	key, err := hex.DecodeString(input.Key)
	if err != nil {
		return err
	}
	query, err := serverapi.New(input.QueryURL, key)
	if err != nil {
		return err
	}
	var spec serverapi.RunSpec
	if err := json.Unmarshal(input.Spec, &spec); err != nil {
		return err
	}
	spec.Raw = input.Spec
	mini, err := miniredis.Run()
	if err != nil {
		return err
	}
	defer mini.Close()
	client := redis.NewClient(&redis.Options{Addr: mini.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := queue.Init(ctx); err != nil {
		return err
	}
	message := input.Message
	var childPrompt string
	_ = json.Unmarshal(input.Message, &childPrompt)
	chatInput := input.Input
	if chatInput == nil {
		chatInput = &runner.ChatInput{Message: message, StartReason: "user"}
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: input.SessionID, UserID: input.UserID, RunID: input.RunID,
		Kind: "start", Input: chatInput}); err != nil {
		return err
	}
	claims, err := queue.ClaimNew(ctx, "replay-fixture", 1)
	if err != nil {
		return err
	}
	if len(claims) != 1 {
		return fmt.Errorf("expected one claim, got %d", len(claims))
	}
	model := &recordingModel{output: input.Output, prompt: childPrompt, child: input.Child, pauseChild: input.PauseChild, headless: spec.Headless}
	engine := loop.Engine{Redis: queue, Server: queryServer{Client: query, spec: spec}, Model: model,
		NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
			return noTools{inputRoot: input.InputWorkspace, cwd: spec.CWD}, nil
		},
		Workspace: input.Workspace, RunnerID: "replay-fixture", UserLimit: 1}
	if err := engine.Run(ctx, claims[0]); err != nil {
		return err
	}
	reader := server.RunnerLogReader{Workspace: input.Workspace, SessionID: input.SessionID, IncludeContext: true}
	records, err := reader.Read(ctx, 0)
	if err != nil {
		return err
	}
	history, err := sessions.ReadRootHistoryAt(input.Workspace, input.SessionID)
	if err != nil {
		return err
	}
	// Public replay envelopes intentionally omit raw run/control fields. This
	// fixture checks both durable facts and their public events independently.
	for i, record := range records {
		for _, entry := range history.Entries {
			if entry.LogSeq != record["log_seq"] {
				continue
			}
			encoded, err := json.Marshal(entry)
			if err != nil {
				return err
			}
			var raw map[string]any
			if err = json.Unmarshal(encoded, &raw); err != nil {
				return err
			}
			raw["events"] = record["events"]
			records[i] = raw
			break
		}
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"model": model.model, "thinking": model.thinking, "messages": model.messages, "child_messages": model.childMessages, "tools": model.tools, "child_tools": model.childTools, "records": records, "pending_questions": sessions.PendingQuestions(history)})
}
