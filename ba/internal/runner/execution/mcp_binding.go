package execution

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
)

// RunningSandboxMCPBinding asks BSS to ensure and locate the user's default
// sandbox. BSS owns container discovery and Docker port binding; BA supplies
// its container-scoped daemon credential through BSS's authenticated exec API.
func RunningSandboxMCPBinding(ctx context.Context, user string, key []byte) (address, token string, err error) {
	return sandboxStdioBinding(ctx, serverapi.RunSpec{UserID: user}, key)
}

// CodeModeBinding resolves the same persistent or temporary sandbox as the runner.
func CodeModeBinding(ctx context.Context, spec serverapi.RunSpec, key []byte) (string, string, error) {
	if spec.SandboxServiceSpec == nil && spec.SandboxAddress != "" && spec.ContainerID != "" {
		token, err := serviceauth.DaemonToken(key, spec.ContainerID)
		return spec.SandboxAddress, token, err
	}
	return sandboxStdioBinding(ctx, spec, key)
}

func sandboxStdioBinding(ctx context.Context, spec serverapi.RunSpec, key []byte) (address, token string, err error) {
	target := strings.TrimSpace(os.Getenv("BLADE_SERVICE_SANDBOX_URL"))
	serviceToken := strings.TrimSpace(os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN"))
	if target == "" || serviceToken == "" {
		return "", "", errors.New("sandbox service connection is not configured")
	}
	conn, err := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return "", "", err
	}
	defer conn.Close()
	callCtx, cancel := context.WithTimeout(metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+serviceToken), 15*time.Second)
	defer cancel()
	lifecycle := bsspb.NewLifecycleServiceClient(conn)
	var resp *bsspb.EnsureRunningResponse
	if ss := spec.SandboxServiceSpec; ss != nil && ss.TemporaryTaskID != "" {
		resp, err = lifecycle.EnsureTemporary(callCtx, &bsspb.EnsureTemporaryRequest{UserId: ss.UserID, TaskId: ss.TemporaryTaskID, ImageTag: ss.ImageTag})
	} else {
		request := &bsspb.EnsureRunningRequest{UserId: spec.UserID}
		if ss := spec.SandboxServiceSpec; ss != nil {
			request.UserId = ss.UserID
			request.ImageTag = ss.ImageTag
			request.SandboxType = ss.SandboxType
		}
		resp, err = lifecycle.EnsureRunning(callCtx, request)
	}
	if err != nil {
		return "", "", err
	}
	if resp.GetContainerId() == "" {
		return "", "", errors.New("sandbox service returned an empty container id")
	}
	if resp.GetDaemonHostPort() <= 0 {
		return "", "", errors.New("sandbox runner daemon port is unavailable; reset the sandbox to recreate it")
	}
	host := strings.TrimSpace(os.Getenv("BLADE_BROWSERD_PROXY_HOST"))
	if host == "" {
		host, err = sandboxServiceHostname(target)
		if err != nil {
			return "", "", err
		}
	}
	token, err = serviceauth.DaemonToken(key, resp.GetContainerId())
	if err != nil {
		return "", "", err
	}
	address = net.JoinHostPort(host, strconv.Itoa(int(resp.GetDaemonHostPort())))
	if err := ensureMCPDaemon(callCtx, bsspb.NewExecServiceClient(conn), resp.GetContainerId(), address, token); err != nil {
		return "", "", err
	}
	return address, token, nil
}

func ensureMCPDaemon(ctx context.Context, service bsspb.ExecServiceClient, container, address, token string) error {
	probe := func() (bool, error) {
		probeCtx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		client, err := Dial(probeCtx, address, token)
		if err != nil {
			return false, err
		}
		defer client.Close()
		_, err = client.Call(probeCtx, "mcp-ready-"+newID(), "ping", nil, nil)
		// Docker's published port can accept TCP before any daemon listens
		// inside the container, then immediately close/reset the connection.
		if errors.Is(err, ErrDisconnected) || probeCtx.Err() != nil {
			return false, err
		}
		return true, err
	}
	if listening, err := probe(); listening {
		return err
	}
	script := "if ! pgrep -af '^/usr/local/bin/blade daemon --tcp 0.0.0.0:9225 ' >/dev/null; then nohup /usr/local/bin/blade daemon --tcp 0.0.0.0:9225 --workspace /root --home /root >/tmp/blade-daemon-9225.log 2>&1 </dev/null & fi"
	started, err := service.Start(ctx, &bsspb.StartRequest{ContainerId: container,
		Cmd: []string{"/bin/sh", "-c", script}, Env: map[string]string{"BLADE_SANDBOX_DAEMON_TOKEN": token}})
	if err != nil {
		return fmt.Errorf("start authenticated sandbox MCP daemon: %w", err)
	}
	if started.GetExecId() == "" {
		return errors.New("sandbox service returned an empty daemon setup exec id")
	}
	stream, err := service.Attach(ctx, &bsspb.AttachRequest{ExecId: started.GetExecId()})
	if err != nil {
		return fmt.Errorf("attach sandbox MCP daemon setup: %w", err)
	}
	for {
		chunk, err := stream.Recv()
		if err != nil {
			return fmt.Errorf("finish sandbox MCP daemon setup: %w", err)
		}
		if chunk.GetClosed() {
			if chunk.GetExitCode() != 0 {
				return errors.New("sandbox MCP daemon setup failed")
			}
			break
		}
	}
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		if listening, err := probe(); listening {
			return err
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("sandbox MCP daemon did not become ready: %w", ctx.Err())
		case <-tick.C:
		}
	}
}

func sandboxServiceHostname(target string) (string, error) {
	value := strings.TrimSpace(target)
	if value == "" {
		return "", errors.New("sandbox service host is unavailable")
	}
	if strings.Contains(value, "://") {
		u, err := url.Parse(value)
		if err != nil {
			return "", errors.New("invalid sandbox service URL")
		}
		if host := u.Hostname(); host != "" {
			return host, nil
		}
		value = strings.TrimPrefix(u.Path, "/")
	}
	if host, _, err := net.SplitHostPort(value); err == nil {
		if host != "" {
			return host, nil
		}
	}
	if strings.Count(value, ":") == 0 && !strings.Contains(value, "/") {
		return value, nil
	}
	return "", errors.New("cannot derive sandbox service host from BLADE_SERVICE_SANDBOX_URL")
}
