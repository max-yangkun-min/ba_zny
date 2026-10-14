package execution

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
)

// RunningSandboxMCPBinding asks BSS to ensure and locate the user's default
// sandbox. BSS owns container discovery, daemon startup, and Docker port binding.
func RunningSandboxMCPBinding(ctx context.Context, user string, key []byte) (address, token string, err error) {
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
	resp, err := bsspb.NewLifecycleServiceClient(conn).EnsureRunning(callCtx, &bsspb.EnsureRunningRequest{UserId: user})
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
	return net.JoinHostPort(host, strconv.Itoa(int(resp.GetDaemonHostPort()))), token, err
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
		// gRPC DNS targets commonly use dns:///host:port.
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
