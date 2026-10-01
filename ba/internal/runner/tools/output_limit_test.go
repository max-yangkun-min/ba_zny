package tools

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestCommandToolsShareBoundedTCPExecution(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		scanner := bufio.NewScanner(conn)
		for scanner.Scan() {
			var request struct {
				ID, Method string
				Params     map[string]any
			}
			if err := json.Unmarshal(scanner.Bytes(), &request); err != nil {
				t.Error(err)
				return
			}
			write := func(frame map[string]any) bool {
				frame["id"] = request.ID
				data, _ := json.Marshal(frame)
				var header [4]byte
				binary.BigEndian.PutUint32(header[:], uint32(len(data)))
				_, err := conn.Write(append(header[:], data...))
				return err == nil
			}
			if request.Method == "execute_command" {
				if request.Params["max_output_bytes"] != float64(100*1024) {
					t.Errorf("missing execution cap: %v", request.Params["max_output_bytes"])
				}
				// A peer that ignores the requested limit must not grow the tool buffer.
				for range 32 {
					if !write(map[string]any{"type": "output", "data_base64": base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 8192)))}) {
						return
					}
				}
			}
			if !write(map[string]any{"type": "result", "ok": true, "result": map[string]any{"exit_code": 0}}) {
				return
			}
		}
	}()
	spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", RuntimeType: "sandbox", ContainerID: "fixture",
		SandboxAddress: listener.Addr().String(), CWD: "/workspace", BgHostRoot: filepath.Join(t.TempDir(), "bg_logs"), BgContainerRoot: "/var/blade/bg"}
	exec, err := execution.Open(context.Background(), spec, nil, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { exec.Close(); <-done }()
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
	// BgBash uses the same execution adapter without an output callback; excess
	// launch output is drained and does not change the persisted background job.
	if result := d.bgBash(ctx, map[string]any{"command": "noisy", "description": "background work"}); result.IsError || result.Interrupted || !strings.Contains(result.Output, `"status":"running"`) {
		t.Fatalf("BgBash result=%+v", result)
	}
}
