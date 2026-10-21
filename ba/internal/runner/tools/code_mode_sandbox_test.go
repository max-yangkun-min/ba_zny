//go:build acceptance

package tools

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/codemode"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

var codeSandboxImage = flag.String("code-mode-sandbox-image", "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v2610.0.0-beta.49", "local sandbox image for Code Mode acceptance")

// This opt-in test starts an isolated Docker sandbox and drives the real
// Dispatcher, Skill manifest, dependency launcher, stdio protocol and compiler.
// Its market endpoint deliberately returns a controlled dataset, not live data.
func TestCodeModeDockerPython(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	if _, err := codemode.RuntimeDirectory(); err != nil {
		t.Fatal(err)
	}
	root, err := filepath.Abs("../../../..")
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	binary := filepath.Join(temp, "blade")
	command := exec.CommandContext(ctx, "go", "build", "-o", binary, ".")
	command.Dir = filepath.Join(root, "builtin/clis/blade-cli")
	command.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=linux", "GOARCH=amd64")
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("build daemon: %v %s", err, output)
	}
	skill := filepath.Join(temp, "strategy")
	if err = os.MkdirAll(filepath.Join(skill, "python"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"SKILL.md", "mcp.json", "python/server.py", "python/compute.py", "python/pyproject.toml", "python/launch.py"} {
		data, err := os.ReadFile(filepath.Join(root, "docs/examples/code-mode/strategy", file))
		if err != nil {
			t.Fatal(err)
		}
		if file == "python/server.py" {
			// Acceptance-only probes observe the actual MCP process, not a mock
			// connection pointer. Keep them out of the distributed Skill example.
			data = []byte(strings.Replace(string(data), `if __name__ == "__main__":`, `
@mcp.tool()
def process_probe() -> dict[str, int]:
    import os
    return {"pid": os.getpid()}

@mcp.tool()
def wait_for_cancel() -> dict[str, int]:
    import os, time
    Path("/root/python-cancel-ready").write_text(str(os.getpid()))
    while True:
        time.sleep(1)

if __name__ == "__main__":`, 1))
		}
		if err = os.WriteFile(filepath.Join(skill, file), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	key := make([]byte, 32)
	token, err := serviceauth.DaemonToken(key, "code-mode-test")
	if err != nil {
		t.Fatal(err)
	}
	run := exec.CommandContext(ctx, "docker", "run", "--rm", "-d", "--platform=linux/amd64", "-p", "127.0.0.1::9225", "-v", binary+":/blade:ro", "-v", skill+":/skill", "-e", "BLADE_SANDBOX_DAEMON_TOKEN="+token, "--entrypoint", "/blade", *codeSandboxImage, "daemon", "--tcp", "0.0.0.0:9225", "--workspace", "/root", "--home", "/root")
	output, err := run.CombinedOutput()
	if err != nil {
		t.Fatalf("start sandbox: %v %s", err, output)
	}
	container := strings.TrimSpace(string(output))
	if i := strings.LastIndex(container, "\n"); i >= 0 {
		container = container[i+1:]
	}
	t.Cleanup(func() { _ = exec.Command("docker", "rm", "-f", container).Run() })
	output, err = exec.CommandContext(ctx, "docker", "port", container, "9225/tcp").Output()
	if err != nil {
		t.Fatal(err)
	}
	address := strings.TrimSpace(string(output))
	for {
		conn, err := net.DialTimeout("tcp", address, 100*time.Millisecond)
		if err == nil {
			conn.Close()
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
	env, err := execution.Open(ctx, serverapi.RunSpec{SandboxAddress: address, ContainerID: "code-mode-test"}, nil, key)
	if err != nil {
		t.Fatal(err)
	}
	defer env.Close()
	market := lazytools.Tool{Tool: "session:market/daily", Description: "daily market data", InputSchema: map[string]any{"type": "object", "additionalProperties": false}, OutputSchema: map[string]any{"type": "object", "properties": map[string]any{"bars": map[string]any{"type": "array", "items": map[string]any{"type": "object", "properties": map[string]any{"code": map[string]any{"type": "string"}, "close": map[string]any{"type": "number"}}, "required": []string{"code", "close"}}}}, "required": []string{"bars"}}}
	bars := []map[string]any{}
	var lines strings.Builder
	for i := 0; i < 10000; i++ {
		bar := map[string]any{"code": fmt.Sprintf("%06d.SH", i), "close": i % 100}
		bars = append(bars, bar)
		line, _ := json.Marshal(bar)
		lines.Write(line)
		lines.WriteByte('\n')
	}
	payload, _ := json.Marshal(map[string]any{"bars": bars})
	if err = env.WriteFile(ctx, "/root/bars.jsonl", []byte(lines.String())); err != nil {
		t.Fatal(err)
	}
	var calls, ordinaryCalls atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != serviceauth.Bearer(key) {
			t.Error("runner identity lost")
		}
		switch r.URL.Path {
		case "/api/internal/runner/plugins/search-catalog":
			json.NewEncoder(w).Encode([]lazytools.Source{{ID: "session:market", Status: "可用", Tools: []lazytools.Tool{market}}})
		case "/api/internal/runner/plugins/run", "/api/internal/runner/plugins/code-run":
			var input map[string]any
			json.NewDecoder(r.Body).Decode(&input)
			if input["session_id"] != "code-test" || input["source"] != "session:market" || input["tool"] != "daily" {
				t.Error("wrong invocation identity", input)
			}
			if r.URL.Path == "/api/internal/runner/plugins/run" {
				ordinaryCalls.Add(1)
				json.NewEncoder(w).Encode(map[string]any{"output": "ordinary tool result"})
				return
			}
			calls.Add(1)
			json.NewEncoder(w).Encode(map[string]any{"program_value": json.RawMessage(payload), "output": "program data"})
		default:
			t.Error("unexpected gateway request", r.URL.Path)
			http.Error(w, "unexpected", 500)
		}
	}))
	defer gateway.Close()
	api, err := serverapi.New(gateway.URL, key)
	if err != nil {
		t.Fatal(err)
	}
	api.EnablePluginGateway(gateway.URL)
	d := &Dispatcher{execution: env, key: key, api: api, lookup: serverapi.Lookup{SessionID: "code-test", UserID: "alice", EffectiveMode: "executing"}, spec: serverapi.RunSpec{SessionID: "code-test", UserID: "alice", Mode: "executing", SandboxAddress: address, ContainerID: "code-mode-test", CWD: "/root"}, env: map[string]string{"PIP_INDEX_URL": "https://pypi.org/simple", "PIP_RETRIES": "0", "PIP_DEFAULT_TIMEOUT": "10"}}
	defer d.Close()
	attached := d.Call(ctx, "root", "lazy:run", "attach", map[string]any{"tool": "platform:code/attach_skill", "arguments": map[string]any{"skill_path": "/skill"}})
	if attached.IsError {
		t.Fatal(attached.Output)
	}
	var binding struct {
		Source string           `json:"source"`
		Tools  []lazytools.Tool `json:"tools"`
	}
	if err = json.Unmarshal([]byte(attached.Output), &binding); err != nil {
		t.Fatal(err)
	}
	names := map[string]string{}
	for _, tool := range binding.Tools {
		_, name, _ := lazytools.Parse(tool.Tool)
		names[name] = tool.CodeName
	}
	searched := d.Call(ctx, "root", "lazy:search", "search", map[string]any{"query": "daily"})
	if searched.IsError || !strings.Contains(searched.Output, "session_market.daily") {
		t.Fatal(searched.Output)
	}
	searchSkill := d.Call(ctx, "root", "lazy:search", "skill-search", map[string]any{"query": "screen"})
	if searchSkill.IsError || !strings.Contains(searchSkill.Output, binding.Source) {
		t.Fatal(searchSkill.Output)
	}
	for _, query := range []string{"readFile", "writeFile"} {
		found := d.Call(ctx, "root", "lazy:search", "files-search", map[string]any{"query": query})
		if found.IsError || !strings.Contains(found.Output, "ba.platform.files."+query) {
			t.Fatal(found.Output)
		}
	}
	ordinary := d.Call(ctx, "root", "lazy:run", "ordinary", map[string]any{"tool": market.Tool, "arguments": map[string]any{}})
	if ordinary.IsError || ordinaryCalls.Load() != 1 {
		t.Fatalf("ordinary lazy invocation did not preserve the same identity: %+v", ordinary)
	}
	runProgram := func(code string) codemode.Result {
		result := d.Call(ctx, "root", "code:run", "run", map[string]any{"code": code})
		var out codemode.Result
		if err = json.Unmarshal([]byte(result.Output), &out); err != nil {
			t.Fatalf("%v: %s", err, result.Output)
		}
		return out
	}
	bad := runProgram(fmt.Sprintf(`const x = await ba.lazytools.session_market.daily({}); await %s({bars:x.bars.map(b=>b.code),min_close:1});`, names["screen"]))
	if bad.Status != "precheck_error" || calls.Load() != 0 {
		t.Fatalf("bad chain had effects: %+v", bad)
	}
	program := fmt.Sprintf(`const before = await %s({});
 const market = await ba.lazytools.session_market.daily({});
 const a = await %s({bars:market.bars,min_close:99});
 const b = await %s({path:"/root/bars.jsonl",min_close:99});
 await ba.platform.files.writeFile({path:"summary.json",content:JSON.stringify({count:a.selected.length})});
	 const saved = await ba.platform.files.readFile({path:"summary.json"});
	 const after = await %s({});
	 text({analyzed:a.analyzed,selected:a.selected.length,fileSelected:b.selected.length,saved:JSON.parse(saved.content).count,processReused:before.pid>0 && before.pid===after.pid});`, names["process_probe"], names["screen"], names["screen_file"], names["process_probe"])
	start := time.Now()
	result := runProgram(program)
	encoded, _ := json.Marshal(result)
	if result.Status != "completed" || calls.Load() != 1 || len(result.Calls) != 7 || !strings.Contains(string(encoded), `"analyzed":10000`) || !strings.Contains(string(encoded), `"fileSelected":100`) || !strings.Contains(string(encoded), `"processReused":true`) || len(encoded) > 4000 {
		t.Fatalf("chain failed: %s calls=%d", encoded, calls.Load())
	}
	if d.skillMCP[binding.Source].session != nil {
		t.Fatal("Python process retained after Code Mode completion")
	}
	for _, record := range result.Calls {
		raw, err := env.ReadFile(ctx, record.Audit, 4<<20)
		if err != nil {
			t.Fatal(err)
		}
		var audit struct {
			Call codemode.Call `json:"call"`
		}
		json.Unmarshal(raw, &audit)
		args, _ := json.Marshal(audit.Call.Arguments)
		t.Logf("tool=%s args=%d bytes duration=%d ms audit=%s", record.Tool, len(args), record.DurationMS, record.Audit)
	}
	t.Logf("real Dispatcher + Skill manifest + sandbox Node + Python MCP: input=%d bytes, model=%d bytes, elapsed=%s, result=%s", len(payload), len(encoded), time.Since(start), encoded)
	stopCtx, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan loop.ToolResult, 1)
	go func() {
		done <- d.Call(stopCtx, "root", "code:run", "cancel", map[string]any{"code": `await ba.platform.files.writeFile({path:'/root/code-ready',content:'yes'}); while(true){}`})
	}()
	for {
		info, err := env.Stat(ctx, "/root/code-ready")
		if err != nil {
			t.Fatal(err)
		}
		if info.Exists {
			break
		}
		select {
		case failed := <-done:
			t.Fatalf("program exited before cancellation: %+v", failed)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
	stop()
	select {
	case stopped := <-done:
		var out codemode.Result
		json.Unmarshal([]byte(stopped.Output), &out)
		if out.Status != "interrupted" || !stopped.Canceled || stopped.Interrupted {
			t.Fatalf("cancel failed: %+v", out)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("program did not stop")
	}
	pythonCtx, stopPython := context.WithCancel(ctx)
	defer stopPython()
	go func() {
		done <- d.Call(pythonCtx, "root", "code:run", "cancel-python", map[string]any{"code": fmt.Sprintf("await %s({});", names["wait_for_cancel"])})
	}()
	var pythonPID int
	for {
		info, statErr := env.Stat(ctx, "/root/python-cancel-ready")
		if statErr != nil {
			t.Fatal(statErr)
		}
		if info.Exists {
			value, readErr := env.ReadFile(ctx, "/root/python-cancel-ready", 100)
			if readErr != nil {
				t.Fatal(readErr)
			}
			pythonPID, err = strconv.Atoi(strings.TrimSpace(string(value)))
			if err != nil || pythonPID < 1 {
				t.Fatalf("invalid Python process marker: %q", value)
			}
			break
		}
		select {
		case failed := <-done:
			t.Fatalf("Python exited before cancellation: %+v", failed)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
	stopPython()
	select {
	case stopped := <-done:
		var out codemode.Result
		if json.Unmarshal([]byte(stopped.Output), &out) != nil || out.Status != "interrupted" || !stopped.Canceled || stopped.Interrupted || len(out.Calls) != 1 || out.Calls[0].Status != "interrupted" {
			t.Fatalf("Python cancellation was not preserved: %+v, %+v", stopped, out)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("Python invocation did not stop")
	}
	if d.skillMCP[binding.Source].session != nil {
		t.Fatal("cancelled Python connection retained")
	}
	if info, err := env.Stat(ctx, fmt.Sprintf("/proc/%d", pythonPID)); err != nil || info.Exists {
		t.Fatalf("Python process still present after cancellation: %+v %v", info, err)
	}
	t.Logf("same user/session for ordinary and Code Mode calls; same Python PID reused; in-flight Python PID %d terminated and nested interruption audited", pythonPID)
}
