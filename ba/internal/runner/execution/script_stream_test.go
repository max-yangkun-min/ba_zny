//go:build !windows

package execution

import (
	"bytes"
	"context"
	"net"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
)

type localScript struct {
	bsspb.UnimplementedExecServiceServer
	command []string
}

func (s *localScript) Start(_ context.Context, req *bsspb.StartRequest) (*bsspb.StartResponse, error) {
	s.command = req.Cmd
	return &bsspb.StartResponse{ExecId: "local-script"}, nil
}
func (s *localScript) Attach(_ *bsspb.AttachRequest, stream grpc.ServerStreamingServer[bsspb.ExecOutputChunk]) error {
	cmd := exec.CommandContext(stream.Context(), s.command[0], s.command[1:]...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	code := 0
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			code = exit.ExitCode()
		} else {
			return err
		}
	}
	return stream.Send(&bsspb.ExecOutputChunk{Stdout: stdout.Bytes(), Stderr: stderr.Bytes(), Closed: true, ExitCode: int32(code)})
}
func TestSandboxScriptKeepsStdoutSeparateAndBoundsBothStreams(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer()
	bsspb.RegisterLifecycleServiceServer(server, &scriptLifecycle{})
	bsspb.RegisterExecServiceServer(server, &localScript{})
	go server.Serve(listener)
	t.Cleanup(server.Stop)
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", listener.Addr().String())
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "synthetic-test-token")
	t.Cleanup(func() {
		bssConnection.Lock()
		defer bssConnection.Unlock()
		if bssConnection.conn != nil {
			bssConnection.conn.Close()
			bssConnection.conn = nil
		}
	})
	for _, tc := range []struct {
		name, script, stdout string
		code                 int
		truncated            bool
	}{
		{"stderr marker", "printf facts; echo SKIPP_THIS_RUN >&2", "facts", 0, false},
		{"stdout marker", "echo SKIPP_THIS_RUN", "SKIPP_THIS_RUN\n", 0, false},
		{"failure", "echo SKIPP_THIS_RUN; exit 7", "SKIPP_THIS_RUN\n", 7, false},
		{"large streams", "head -c 110000 /dev/zero; head -c 110000 /dev/zero >&2", strings.Repeat("\x00", ScriptOutputBytes), 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := ExecuteSandboxScript(context.Background(), "alice", tc.script, t.TempDir(), 5*time.Second)
			if err != nil || result.ExitCode == nil || *result.ExitCode != tc.code || result.Stdout != tc.stdout || result.StdoutTruncated != tc.truncated {
				t.Fatalf("stdout bytes=%d truncated=%v exit=%v error=%v", len(result.Stdout), result.StdoutTruncated, result.ExitCode, err)
			}
			if tc.name == "stderr marker" && !strings.Contains(result.Output, "SKIPP_THIS_RUN") {
				t.Fatal("stderr diagnostics lost")
			}
			if len(result.Output) > ScriptOutputBytes+100 {
				t.Fatal("combined output is unbounded")
			}
		})
	}
}
