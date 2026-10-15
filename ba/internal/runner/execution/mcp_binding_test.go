package execution

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
)

type mcpDaemonStarter struct {
	bsspb.ExecServiceClient
	start func(context.Context, *bsspb.StartRequest) (*bsspb.StartResponse, error)
}

func (s mcpDaemonStarter) Start(ctx context.Context, request *bsspb.StartRequest, _ ...grpc.CallOption) (*bsspb.StartResponse, error) {
	return s.start(ctx, request)
}

type mcpSetupStream struct{ grpc.ClientStream }

func (mcpSetupStream) Recv() (*bsspb.ExecOutputChunk, error) {
	return &bsspb.ExecOutputChunk{Closed: true}, nil
}

func (s mcpDaemonStarter) Attach(context.Context, *bsspb.AttachRequest, ...grpc.CallOption) (grpc.ServerStreamingClient[bsspb.ExecOutputChunk], error) {
	return mcpSetupStream{}, nil
}

func TestMCPDaemonStartsWithPrivateCredentialAndReusesAuthenticatedListener(t *testing.T) {
	// Model Docker's listening port proxy with no daemon behind it: it accepts
	// TCP and closes the connection until the authenticated BSS Start runs.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	t.Cleanup(func() { listener.Close() })
	var ready atomic.Bool
	starts := 0
	starter := mcpDaemonStarter{start: func(_ context.Context, request *bsspb.StartRequest) (*bsspb.StartResponse, error) {
		starts++
		if request.ContainerId != "owned-container" || request.Env["BLADE_SANDBOX_DAEMON_TOKEN"] != "private-test-token" || strings.Contains(strings.Join(request.Cmd, " "), "private-test-token") {
			t.Fatal("daemon credential must be scoped to the owned container and passed only through environment")
		}
		ready.Store(true)
		return &bsspb.StartResponse{ExecId: "setup"}, nil
	}}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			if !ready.Load() {
				conn.Close()
				continue
			}
			go func(conn net.Conn) {
				defer conn.Close()
				scanner := bufio.NewScanner(conn)
				if !scanner.Scan() {
					return
				}
				var request map[string]any
				if json.Unmarshal(scanner.Bytes(), &request) != nil || request["token"] != "private-test-token" || request["method"] != "ping" {
					t.Error("readiness must authenticate without executing business commands")
					return
				}
				ok := true
				data, _ := json.Marshal(Frame{ID: request["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(`{"ok":true}`)})
				var header [4]byte
				binary.BigEndian.PutUint32(header[:], uint32(len(data)))
				conn.Write(append(header[:], data...))
			}(conn)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for range 2 {
		if err := ensureMCPDaemon(ctx, starter, "owned-container", address, "private-test-token"); err != nil {
			t.Fatal(err)
		}
	}
	if starts != 1 {
		t.Fatalf("started %d daemons, want one across repeated bindings", starts)
	}
}

func TestMCPDaemonDoesNotReplaceListenerThatRejectsCredential(t *testing.T) {
	ok := false
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Error: "unauthorized"}}
	})
	starter := mcpDaemonStarter{start: func(context.Context, *bsspb.StartRequest) (*bsspb.StartResponse, error) {
		t.Fatal("must not replace a live daemon on authentication failure")
		return nil, errors.New("unexpected start")
	}}
	if err := ensureMCPDaemon(context.Background(), starter, "owned-container", address, "wrong"); err == nil {
		t.Fatal("authentication rejection was ignored")
	}
}
