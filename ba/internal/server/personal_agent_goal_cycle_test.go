package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type goalCycleCall struct {
	Name string         `json:"name"`
	Args map[string]any `json:"args"`
}
type goalCycleCommand struct {
	ID         string          `json:"id"`
	Session    string          `json:"conversation_id"`
	Role       string          `json:"role"`
	Capability string          `json:"capability"`
	Payload    string          `json:"payload"`
	Calls      []goalCycleCall `json:"calls"`
}
type goalCycleModel struct {
	calls []goalCycleCall
	index int
}

func (m *goalCycleModel) Complete(_ context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	if m.index == len(m.calls) {
		return llm.Message{Role: "assistant", Content: "done"}, nil
	}
	call := m.calls[m.index]
	m.index++
	args, _ := json.Marshal(call.Args)
	var tool llm.ToolCall
	tool.ID = fmt.Sprintf("call-%d", m.index)
	tool.Type = "function"
	tool.Function.Name = call.Name
	tool.Function.Arguments = string(args)
	return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{tool}}, nil
}

type goalCycleTools struct {
	dispatcher *sessionmcp.Dispatcher
	session    string
}

func (t goalCycleTools) Close() error { return nil }
func (t goalCycleTools) Call(ctx context.Context, _, name, callID string, args map[string]any) loop.ToolResult {
	if name == "headless:submit_result" {
		return loop.ToolResult{Output: `{"status":"submitted"}`, Terminal: args}
	}
	identity := llm.CallIdentityFromContext(ctx)
	ctx = sessionmcp.WithInvocation(ctx, sessionmcp.Invocation{ExecutionID: identity.RunID, RequestID: identity.RequestID, ToolCallID: callID})
	result, err := t.dispatcher.AdmitAndDispatch(ctx, sessionmcp.Identity{UserID: "alice", SessionID: t.session}, "session:pa", strings.TrimPrefix(name, "pa:"), args, sessionmcp.AgentPurpose)
	if err != nil {
		return loop.ToolResult{Output: err.Error(), IsError: true}
	}
	raw, _ := json.Marshal(result)
	return loop.ToolResult{Output: string(raw), IsError: result.IsError}
}

// Opt-in cross-language check. The model is scripted; PA SQLite, SDK tool provider,
// app-RPC admission, Redis claims, runner loop and persisted run_end are real.
func TestPersonalAgentGoalCycle(t *testing.T) {
	if os.Getenv("BLADE_PA_CYCLE_TEST") != "1" {
		t.Skip("run with BLADE_PA_CYCLE_TEST=1 after pnpm install")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	mini := miniredis.RunT(t)
	options := &redis.Options{Addr: mini.Addr()}
	redisClient := redis.NewClient(options)
	defer redisClient.Close()
	queue := runner.Redis{Client: redisClient}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	gateway := apprpc.New(ctx, options, func(context.Context, *http.Request) (string, error) { return "alice", nil })
	defer gateway.Close()
	transport := httptest.NewServer(gateway)
	defer transport.Close()
	root := t.TempDir()
	ready := filepath.Join(root, "ready")
	repository, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	child := exec.CommandContext(ctx, "node", "--import", filepath.Join(repository, "apps/personal-agent/node_modules/tsx/dist/loader.mjs"), "tests/goal-cycle-host.ts", transport.URL, filepath.Join(root, "pa"), ready)
	child.Dir = filepath.Join(repository, "apps/personal-agent")
	child.Stdout = &logs
	child.Stderr = &logs
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = child.Process.Signal(os.Interrupt)
		_ = child.Process.Kill()
		_ = child.Wait()
		if t.Failed() {
			t.Log(logs.String())
		}
	}()
	var endpoint []byte
	for deadline := time.Now().Add(25 * time.Second); time.Now().Before(deadline); {
		endpoint, err = os.ReadFile(ready)
		if err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("PA fixture unavailable: %v", err)
	}
	post := func(path string, input any, out any) {
		t.Helper()
		raw, _ := json.Marshal(input)
		req, e := http.NewRequestWithContext(ctx, "POST", string(endpoint)+path, bytes.NewReader(raw))
		if e != nil {
			t.Fatal(e)
		}
		response, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			var body bytes.Buffer
			_, _ = body.ReadFrom(response.Body)
			t.Fatalf("%s: %s", path, body.String())
		}
		if out != nil {
			if e = json.NewDecoder(response.Body).Decode(out); e != nil {
				t.Fatal(e)
			}
		}
	}
	db, err := sql.Open("sqlite", filepath.Join(root, "tools.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, query := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `INSERT INTO users VALUES('alice','org')`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT,disable_tools_json TEXT)`} {
		if _, err = db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	workspace := filepath.Join(root, "workspace")
	dispatcher := sessionmcp.NewDispatcher(&sessionmcp.Store{DB: db, Workspace: workspace}, appToolConnector(gateway, sessionmcp.HTTPConnector))
	defer dispatcher.Close()
	runNext := func(excludeWorker bool) bool {
		t.Helper()
		var command *goalCycleCommand
		post("/next", map[string]any{"excludeWorker": excludeWorker}, &command)
		if command == nil {
			return false
		}
		meta := filepath.Join(workspace, ".resource-meta", command.Session)
		for _, path := range []string{meta, filepath.Join(workspace, command.Session, ".blade", "history"), filepath.Join(workspace, command.Session, "workspace")} {
			if err = os.MkdirAll(path, 0700); err != nil {
				t.Fatal(err)
			}
		}
		_, err = db.Exec(`INSERT INTO sessions SELECT ?, 'alice','[]','[]' WHERE NOT EXISTS(SELECT 1 FROM sessions WHERE id=?)`, command.Session, command.Session)
		if err != nil {
			t.Fatal(err)
		}
		sources, _ := json.Marshal([]map[string]any{{"id": "pa", "url": "blade-rpc://" + command.Session}})
		secrets, _ := json.Marshal(map[string]string{"pa": command.Capability})
		for name, raw := range map[string][]byte{"mcp-sources.json": sources, "mcp-credentials.json": secrets} {
			if err = os.WriteFile(filepath.Join(meta, name), raw, 0600); err != nil {
				t.Fatal(err)
			}
		}
		// Exercise actual discovery before the model calls the admitted tool.
		names := map[string]string{}
		for _, call := range command.Calls {
			names[call.Name] = "pa:" + call.Name
		}
		names["submit_result"] = "headless:submit_result"
		execution := "run-" + command.ID
		input, _ := json.Marshal(command.Payload)
		_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: command.Session, UserID: "alice", RunID: execution, Kind: "start", Input: &runner.ChatInput{Message: input, ClientRequestID: command.ID}})
		if err != nil {
			t.Fatal(err)
		}
		claims, e := queue.ClaimNew(ctx, "pa-cycle", 1)
		if e != nil || len(claims) != 1 {
			t.Fatalf("claim: %v %v", claims, e)
		}
		raw, _ := json.Marshal(map[string]any{"session_id": command.Session, "user_id": "alice"})
		spec := serverapi.RunSpec{SessionID: command.Session, UserID: "alice", ClientRequestID: command.ID, Provider: serverapi.Provider{Model: "controlled"}, MaxTurns: 10, ToolNames: names, Raw: raw, Headless: command.Role == "worker"}
		engine := loop.Engine{Redis: queue, Workspace: workspace, RunnerID: "pa-cycle", UserLimit: 1, Server: manualStopServer{spec: spec}, Model: &goalCycleModel{calls: command.Calls}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
			return goalCycleTools{dispatcher, command.Session}, nil
		}}
		if e = engine.Run(ctx, claims[0]); e != nil {
			t.Fatal(e)
		}
		history, e := sessions.ReadHistoryAt(workspace, command.Session)
		if e != nil {
			t.Fatal(e)
		}
		for _, entry := range history.Entries {
			if entry.Kind == "message" {
				var message map[string]any
				_ = json.Unmarshal(entry.Message, &message)
				if message["role"] == "tool" && message["_error"] == true {
					t.Fatalf("tool failed: %s", entry.Message)
				}
			}
		}
		post("/end", map[string]any{"commandId": command.ID, "executionId": execution, "entries": history.Entries}, nil)
		return true
	}
	post("/tick", nil, nil)
	if !runNext(false) || !runNext(false) {
		t.Fatal("proactive/main did not run")
	}
	// The same worker spans two further two-hour checks; no second action/task.
	for i := 0; i < 2; i++ {
		post("/tick", nil, nil)
		if !runNext(true) || runNext(true) {
			t.Fatal("unexpected duplicate background command")
		}
	}
	if !runNext(false) || !runNext(false) {
		t.Fatal("worker/result did not run")
	}
	for i := 0; i < 2; i++ {
		post("/tick", nil, nil)
		if !runNext(false) || runNext(false) {
			t.Fatal("waiting generated duplicate work")
		}
	}
	var evidence map[string]any
	post("/verify", nil, &evidence)
	t.Logf("persisted association: %v", evidence)
	if !runNext(false) {
		t.Fatal("next user input missing")
	}
	post("/continued", nil, nil)
}
