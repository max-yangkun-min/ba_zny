package tools

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type fakeEnvironment struct {
	executeErr    error
	fileErr       error
	path          string
	command       execution.Command
	commandOutput string
	finalOutput   string
}

func (*fakeEnvironment) EnsureRunning(context.Context) error { return nil }
func (*fakeEnvironment) Close() error                        { return nil }
func (f *fakeEnvironment) Execute(_ context.Context, command execution.Command, output func([]byte)) (execution.CommandResult, error) {
	f.command = command
	if f.commandOutput != "" {
		output([]byte(f.commandOutput))
	} else {
		output([]byte("partial"))
	}
	return execution.CommandResult{Output: f.finalOutput}, f.executeErr
}
func (f *fakeEnvironment) ReadFile(_ context.Context, path string, _ int) ([]byte, error) {
	f.path = path
	return []byte("old"), f.fileErr
}
func (f *fakeEnvironment) WriteFile(_ context.Context, path string, _ []byte, _ ...string) error {
	f.path = path
	return f.fileErr
}
func (f *fakeEnvironment) List(_ context.Context, path string) ([]execution.FileEntry, error) {
	f.path = path
	return nil, f.fileErr
}

func TestFileToolsResolveAfterCDAndGrepFiltersPaths(t *testing.T) {
	env := &fakeEnvironment{}
	d := &Dispatcher{execution: env}
	d.spec.CWD = "/workspace/project"
	d.spec.RuntimeHome = "/home/oai"
	ctx := context.Background()
	d.write(ctx, "write", map[string]any{"path": "notes.txt", "content": "hello"})
	if env.path != "/workspace/project/notes.txt" {
		t.Fatalf("write path=%q", env.path)
	}
	d.readBytes(ctx, "notes.txt")
	if env.path != "/workspace/project/notes.txt" {
		t.Fatalf("read path=%q", env.path)
	}
	d.ls(ctx, "ls", map[string]any{"path": "."})
	if env.path != "/workspace/project" {
		t.Fatalf("list path=%q", env.path)
	}
	d.edit(ctx, "edit", map[string]any{"path": "notes.txt", "edits": []any{map[string]any{"old_text": "old", "new_text": "new"}}})
	if env.path != "/workspace/project/notes.txt" {
		t.Fatalf("edit path=%q", env.path)
	}
	env.commandOutput = "/workspace/project/notes.txt\x001:needle\n/workspace/project/other.txt\x001:needle\n"
	grepResult := d.grep(ctx, "grep", map[string]any{"pattern": "needle", "path": ".", "include": "notes"})
	if !strings.Contains(env.command.Text, "/workspace/project") || !strings.Contains(grepResult.Output, "notes.txt") || strings.Contains(grepResult.Output, "other.txt") {
		t.Fatalf("grep command=%q", env.command.Text)
	}
	if d.resolvePath("$HOME/file.txt") != "/home/oai/file.txt" {
		t.Fatal("home path was not expanded")
	}
	d.spec.PathNamespace = "native"
	d.spec.CWD = `C:\Users\alice\project`
	d.spec.RuntimeHome = `C:\Users\alice`
	if got := d.resolvePath(`notes.txt`); got != `C:\Users\alice\project\notes.txt` {
		t.Fatalf("windows path=%q", got)
	}
}
func (f *fakeEnvironment) Stat(_ context.Context, path string) (execution.FileInfo, error) {
	return execution.FileInfo{CanonicalPath: filepath.Clean(path)}, f.fileErr
}

func TestDispatchExecutionUncertainty(t *testing.T) {
	for _, tc := range []struct {
		name        string
		err         error
		interrupted bool
		message     string
	}{
		{"confirmed timeout", context.DeadlineExceeded, false, "命令执行超时，已停止"},
		{"stop unconfirmed", execution.ErrStopUnconfirmed, true, ""},
		{"disconnected", execution.ErrDisconnected, true, ""},
		{"desktop deadline unknown", errors.Join(execution.ErrResultUnknown, context.DeadlineExceeded), false, "结果未知"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := &Dispatcher{execution: &fakeEnvironment{executeErr: tc.err}}
			result := d.command(context.Background(), "echo test", ".", time.Second)
			if result.Interrupted != tc.interrupted || result.IsError == tc.interrupted ||
				!strings.Contains(result.Output, tc.message) {
				t.Fatalf("unexpected command result: %+v", result)
			}
		})
	}
	d := &Dispatcher{execution: &fakeEnvironment{fileErr: errors.Join(execution.ErrDisconnected, errors.New("closed"))}}
	if result := d.write(context.Background(), "write", map[string]any{"path": "a", "content": "b"}); !result.Interrupted {
		t.Fatalf("unknown write result must interrupt: %+v", result)
	}
}

func TestCompletedOutputDoesNotDuplicateStreamedChunks(t *testing.T) {
	env := &fakeEnvironment{commandOutput: "streamed", finalOutput: "complete"}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace"}}
	ctx := context.Background()
	if result := d.command(ctx, "echo test", "", time.Second); result.Output != "complete" {
		t.Fatalf("command output=%q", result.Output)
	}
	if result := d.bash(ctx, "call", map[string]any{"description": "fixture command", "command": "echo test"}); !strings.Contains(result.Output, `"output":"complete"`) || strings.Contains(result.Output, "streamed") {
		t.Fatalf("Bash output=%q", result.Output)
	}
	_, result, err := d.ExecuteHook(ctx, "echo test", `{}`, time.Second)
	if err != nil || result != "complete" {
		t.Fatalf("hook output=%q err=%v", result, err)
	}
}

func TestBashMCPReceiptUsesServerEnrichment(t *testing.T) {
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		if r.URL.Path != "/internal/runner/enrich-bash-result" || r.Header.Get("Authorization") == "" {
			t.Errorf("invalid enrichment request: %s auth=%q", r.URL.Path, r.Header.Get("Authorization"))
		}
		var body struct {
			SessionID  string         `json:"session_id"`
			ToolCallID string         `json:"tool_call_id"`
			Payload    map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.SessionID != "s1" || body.ToolCallID != "call-1" {
			t.Errorf("enrichment input=%+v err=%v", body, err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"payload":{"command":"mcp2cli","output":"{\"ok\":true}","_meta":{"ui":{"resourceHTML":"<html>card</html>"}}}}`))
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	env := &fakeEnvironment{finalOutput: `{"mcp2cliCall":{"toolName":"show","arguments":{}},"ok":true}`}
	d := &Dispatcher{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"},
		execution: env, spec: serverapi.RunSpec{CWD: "/workspace"}}
	result := d.bash(context.Background(), "call-1", map[string]any{"description": "fixture command", "command": "mcp2cli"})
	if !called || result.IsError || !strings.Contains(result.Output, "resourceHTML") || strings.Contains(result.Output, "mcp2cliCall") {
		t.Fatalf("MCP enrichment was not applied: called=%v result=%+v", called, result)
	}
}

func TestSubmitResultUsesServerValidationBeforeTerminalOutcome(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.URL.Path != "/internal/runner/validate-submit-result" {
			t.Errorf("validation path=%s", r.URL.Path)
		}
		var body struct {
			SessionID    string         `json:"session_id"`
			Arguments    map[string]any `json:"arguments"`
			OutputSchema map[string]any `json:"output_schema"`
			Validator    map[string]any `json:"submit_result_validator"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.SessionID != "s1" || body.OutputSchema["type"] != "object" || body.Validator != nil {
			t.Errorf("validation input=%+v err=%v", body, err)
		}
		w.Header().Set("Content-Type", "application/json")
		if body.Arguments["result"] == "done" {
			_, _ = w.Write([]byte(`{"error":""}`))
		} else {
			_, _ = w.Write([]byte(`{"error":"请提交结果"}`))
		}
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	d := &Dispatcher{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"},
		spec: serverapi.RunSpec{Headless: true, OutputSchema: json.RawMessage(`{"type":"object"}`), SubmitResultValidator: json.RawMessage(`{"type":"operations_analytics","params":{}}`)}}
	invalid := d.call(context.Background(), "root", "headless:submit_result", "call-1", map[string]any{"result": "missing"})
	valid := d.call(context.Background(), "root", "headless:submit_result", "call-2", map[string]any{"result": "done", "err_msg": ""})
	if requests != 2 || !invalid.IsError || invalid.Terminal != nil || valid.IsError || valid.Terminal["result"] != "done" {
		t.Fatalf("validation outcomes: requests=%d invalid=%+v valid=%+v", requests, invalid, valid)
	}
}

func TestCDChangesCWDOnlyAfterCommittedResult(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/runner/platform-tool" {
			t.Errorf("tool path=%s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"result":{"output":"changed","metadata":{"workspace_change":{"to":"/workspace/new"}}},"append_records":[{"kind":"workspace_change","data":{"to":"/workspace/new"}}]}`))
	}))
	defer server.Close()
	api, err := serverapi.New(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	d := &Dispatcher{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"},
		spec: serverapi.RunSpec{CWD: "/workspace/old"}}
	result := d.Call(context.Background(), "root", "workspace:CD", "call-1", map[string]any{"path": "new"})
	if result.IsError || len(result.AppendRecords) != 1 || d.cwd() != "/workspace/old" {
		t.Fatalf("CD changed before commit: cwd=%q result=%+v", d.cwd(), result)
	}
	d.ApplyCommitted(result)
	if d.cwd() != "/workspace/new" {
		t.Fatalf("committed CWD=%q", d.cwd())
	}
}
