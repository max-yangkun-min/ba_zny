//go:build integration

package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type steerIntegrationServer struct{ spec serverapi.RunSpec }

func (s steerIntegrationServer) PrepareRun(context.Context, serverapi.Lookup) (serverapi.PreparedRun, error) {
	return serverapi.PreparedRun{Spec: s.spec, Credential: serverapi.Credential{LLMAPIBase: "http://model"}}, nil
}
func (steerIntegrationServer) GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error) {
	return serverapi.ExecutionBinding{}, nil
}
func (steerIntegrationServer) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error {
	return nil
}
func (steerIntegrationServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{LLMAPIBase: "http://model"}, nil
}
func (steerIntegrationServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	return "manual", nil
}
func (steerIntegrationServer) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	return nil
}

type steerIntegrationModel func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error)

func (f steerIntegrationModel) Complete(c context.Context, r llm.Request, d func(llm.DeltaEvent)) (llm.Message, error) {
	return f(c, r, d)
}

type steerDockerEnvironment struct {
	backgroundExecution
	container string
}

func (e *steerDockerEnvironment) Execute(ctx context.Context, c execution.Command, _ func([]byte)) (execution.CommandResult, error) {
	data, err := exec.CommandContext(ctx, "docker", "exec", e.container, "bash", "-lc", c.Text).CombinedOutput()
	code := 0
	if err != nil {
		code = 1
	}
	return execution.CommandResult{Output: string(data), ExitCode: &code}, err
}
func TestSteerRealCurlAndLazy(t *testing.T) {
	data, err := exec.Command("docker", "run", "--rm", "-d", "--entrypoint", "sleep", "python:3.12-bookworm", "infinity").Output()
	if err != nil {
		t.Fatal(err)
	}
	container := strings.TrimSpace(string(data))
	defer exec.Command("docker", "rm", "-f", container).Run()
	for _, kind := range []string{"curl", "lazy"} {
		t.Run(kind, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			entered, release := make(chan struct{}, 1), make(chan struct{})
			var hits atomic.Int32
			listener, err := net.Listen("tcp", "0.0.0.0:0")
			if err != nil {
				t.Fatal(err)
			}
			endpoint := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				entered <- struct{}{}
				select {
				case <-release:
				case <-r.Context().Done():
					return
				}
				if kind == "lazy" {
					fmt.Fprint(w, `{"output":"late-real-result","is_error":false}`)
				} else {
					fmt.Fprint(w, "late-real-result")
				}
			}))
			endpoint.Listener = listener
			endpoint.Start()
			defer func() { cancel(); endpoint.Close() }()
			_, port, _ := net.SplitHostPort(listener.Addr().String())
			base := "http://127.0.0.1:" + port
			mini := miniredis.RunT(t)
			client := redis.NewClient(&redis.Options{Addr: mini.Addr()})
			defer client.Close()
			queue := runner.Redis{Client: client}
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
			writer, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			_, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "user", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"start"}`)})
			if err != nil {
				t.Fatal(err)
			}
			writer.Close()
			runtimeName := "builtin:Bash"
			args := map[string]any{"command": "curl --noproxy '*' -sS http://host.docker.internal:" + port + "/slow", "description": "等待受控接口响应"}
			if kind == "lazy" {
				runtimeName = "lazy:run"
				args = map[string]any{"tool": lazytools.ID("session:manual", "slow"), "arguments": map[string]any{}}
			}
			spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", Mode: "executing", CWD: "/tmp", WorkspaceRoot: "/tmp", SystemPrompt: "manual", MaxTurns: 8, BranchTip: "user", Provider: serverapi.Provider{Model: "test"}, ToolNames: map[string]string{"Work": runtimeName}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","mode":"executing","model":"test"}`)}
			requests := make(chan llm.Request, 20)
			var modelCalls atomic.Int32
			model := steerIntegrationModel(func(_ context.Context, r llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
				requests <- r
				if modelCalls.Add(1) == 1 {
					call := llm.ToolCall{ID: "real", Type: "function"}
					call.Function.Name = "Work"
					b, _ := json.Marshal(args)
					call.Function.Arguments = string(b)
					return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}, nil
				}
				return llm.Message{Role: "assistant", Content: "continued"}, nil
			})
			engine := &loop.Engine{Redis: queue, Server: steerIntegrationServer{spec}, Model: model, Workspace: workspace, RunnerID: "manual", UserLimit: 2, NewTools: func(c context.Context, s serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (loop.Tool, error) {
				d := &Dispatcher{spec: s, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, env: map[string]string{}, workspace: workspace, cwdState: loop.CWDStateFromContext(c), execution: &steerDockerEnvironment{container: container}}
				if kind == "lazy" {
					api, err := serverapi.New(base, make([]byte, 32))
					if err != nil {
						return nil, err
					}
					api.EnablePluginGateway(base)
					d.api = api
				}
				return d, nil
			}}
			_, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "manual", Kind: "start"})
			if err != nil {
				t.Fatal(err)
			}
			claims, err := queue.ClaimNew(ctx, "manual", 1)
			if err != nil || len(claims) != 1 {
				t.Fatalf("claim %v", err)
			}
			done := make(chan error, 1)
			go func() { done <- engine.Run(ctx, claims[0]) }()
			<-requests
			select {
			case <-entered:
			case <-ctx.Done():
				t.Fatal("real tool did not reach service")
			}
			received := time.Now()
			_, err = queue.SendCommand(ctx, "s1", runner.Command{ID: "direction", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"manual","message":"new-direction"}`)})
			if err != nil {
				t.Fatal(err)
			}
			select {
			case req := <-requests:
				b, _ := json.Marshal(req.Messages)
				if !strings.Contains(string(b), "new-direction") || strings.Contains(string(b), "late-real-result") {
					t.Fatalf("early request %s", b)
				}
				t.Logf("%s: model continued after %v with HTTP response still held", kind, time.Since(received))
			case <-ctx.Done():
				t.Fatal("steering blocked")
			}
			close(release)
			found := false
			for !found {
				select {
				case req := <-requests:
					b, _ := json.Marshal(req.Messages)
					found = strings.Contains(string(b), "late-real-result")
				case <-ctx.Done():
					t.Fatal("late result not delivered")
				}
			}
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-ctx.Done():
				t.Fatal("run not finished")
			}
			if hits.Load() != 1 {
				t.Fatalf("HTTP request count %d", hits.Load())
			}
			t.Logf("%s: actual response delivered automatically, HTTP requests=%d", kind, hits.Load())
		})
	}
}
