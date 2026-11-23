package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

// Resolve once per control request, without creating or waking a sandbox. Every
// probe and signal then uses the same container even if routing changes mid-stop.
func backgroundBSSCommand(db *sql.DB, postgres bool, user string, task *runner.BackgroundTask) runner.BackgroundCommand {
	var route sandboxcluster.Route
	var container string
	return func(ctx context.Context, command string) (string, error) {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if container == "" {
			subject, err := resolveBSSSandboxUserID(ctx, db, postgres, user)
			if err != nil {
				return "", err
			}
			route, err = resolveBSSPanelRoute(ctx, subject)
			if err != nil {
				return "", err
			}
			if route.ServiceToken == "" {
				return "", errors.New("BSS service credential is unavailable")
			}
			if task != nil && task.SandboxID != "" {
				if task.NodeID != route.NodeID || task.Generation != route.Generation {
					return "", errors.New("background sandbox binding has changed")
				}
				container = task.SandboxID
			} else {
				state, err := sandboxcluster.Lookup(ctx, route, subject, "default")
				if task != nil && status.Code(err) == codes.NotFound {
					return "", runner.ErrBackgroundSandboxGone
				}
				if err != nil {
					return "", err
				}
				if state.GetStatus() != "running" || state.GetContainerId() == "" {
					return "", errors.New("sandbox is not running")
				}
				container = state.GetContainerId()
			}
		}
		return runBackgroundBSSCommand(ctx, route, container, command)
	}
}

func runBackgroundBSSCommand(ctx context.Context, route sandboxcluster.Route, container, command string) (string, error) {
	conn, err := sandboxcluster.Connection(route.GRPCEndpoint)
	if err != nil {
		return "", err
	}
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+route.ServiceToken)
	client := bsspb.NewExecServiceClient(conn)
	result, err := client.RunCommand(ctx, &bsspb.RunCommandRequest{ContainerId: container, Command: command, Cwd: "/root", TimeoutSec: 8})
	if err != nil {
		return "", err
	}
	if result.GetDaemonAvailable() {
		if result.GetTimedOut() || result.GetExitCode() != 0 {
			return "", fmt.Errorf("background control command failed: exit %d", result.GetExitCode())
		}
		return result.GetOutput(), nil
	}
	// BSS also supports sandboxes whose command daemon is not connected.
	started, err := client.Start(ctx, &bsspb.StartRequest{ContainerId: container, Cmd: []string{"/bin/sh", "-c", command}})
	if err != nil {
		return "", err
	}
	if started.GetExecId() == "" {
		return "", errors.New("empty background control exec id")
	}
	stream, err := client.Attach(ctx, &bsspb.AttachRequest{ExecId: started.GetExecId()})
	if err != nil {
		return "", err
	}
	var out strings.Builder
	for {
		chunk, err := stream.Recv()
		if err != nil {
			return "", err
		}
		if out.Len()+len(chunk.GetStdout()) > 64*1024 {
			return "", errors.New("background control output limit exceeded")
		}
		out.Write(chunk.GetStdout())
		if chunk.GetClosed() {
			if chunk.GetExitCode() != 0 {
				return "", fmt.Errorf("background control command failed: exit %d", chunk.GetExitCode())
			}
			return out.String(), nil
		}
	}
}
