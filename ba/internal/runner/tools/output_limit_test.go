package tools

import (
	"context"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type outputLimitBSS struct {
	bsspb.UnimplementedExecServiceServer
}

func (*outputLimitBSS) RunCommand(_ context.Context, r *bsspb.RunCommandRequest) (*bsspb.RunCommandResponse, error) {
	return &bsspb.RunCommandResponse{DaemonAvailable: true, Output: strings.Repeat("x", 256*1024)}, nil
}
func TestCommandToolsShareBoundedBSSExecution(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer()
	bsspb.RegisterExecServiceServer(server, &outputLimitBSS{})
	go server.Serve(listener)
	defer server.Stop()
	t.Cleanup(sandboxcluster.CloseConnections)
	ss := serverapi.SandboxServiceSpec{UserID: "alice"}
	spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", SandboxServiceSpec: &ss, CWD: "/workspace", BgHostRoot: filepath.Join(t.TempDir(), "bg_logs"), BgContainerRoot: "/var/blade/bg"}
	key := make([]byte, 32)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/runner/prepare-sandbox" {
			http.NotFound(w, r)
			return
		}
		json.NewEncoder(w).Encode(serverapi.PreparedSandbox{ContainerID: "fixture", Spec: ss, Route: sandboxcluster.Route{GRPCEndpoint: listener.Addr().String(), ServiceToken: "fixture-node-token"}})
	}))
	defer gateway.Close()
	api, err := serverapi.New(gateway.URL, key)
	if err != nil {
		t.Fatal(err)
	}
	exec, err := execution.Open(spec, api)
	if err != nil {
		t.Fatal(err)
	}
	defer exec.Close()
	d := &Dispatcher{spec: spec, execution: exec, workspace: t.TempDir()}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	result := d.bash(ctx, "bash", map[string]any{"command": "noisy", "description": "read output"})
	var payload struct {
		Output    string
		Truncated bool
		ExitCode  int
	}
	if err := json.Unmarshal([]byte(result.Output), &payload); err != nil {
		t.Fatal(err)
	}
	if result.IsError || result.Interrupted || len(payload.Output) != 100*1024 || !payload.Truncated || payload.ExitCode != 0 {
		t.Fatalf("Bash output bytes=%d truncated=%v exit=%d error=%v interrupted=%v", len(payload.Output), payload.Truncated, payload.ExitCode, result.IsError, result.Interrupted)
	}
	if result := d.command(ctx, "read output", "", time.Second); result.IsError || !result.Truncated || !strings.HasSuffix(result.Output, "（输出已截断）") {
		t.Fatalf("command bytes=%d truncated=%v error=%v", len(result.Output), result.Truncated, result.IsError)
	}
	if exit, output, err := d.ExecuteHook(ctx, "hook", "{}", time.Second); err != nil || exit != 0 || len(output) != 100*1024 {
		t.Fatalf("hook exit=%d output bytes=%d err=%v", exit, len(output), err)
	}
	if result := d.bgBash(ctx, map[string]any{"command": "noisy", "description": "background work"}); result.IsError || result.Interrupted || !strings.Contains(result.Output, `"status":"running"`) {
		t.Fatalf("BgBash result=%+v", result)
	}
}
