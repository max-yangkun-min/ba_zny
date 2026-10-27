package sandboxcluster

import (
	"context"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc/metadata"
)

// Lookup reads an existing sandbox without creating it or changing its activity.
// BSS uses the existing ensure wire types for this read-only lifecycle method.
func Lookup(ctx context.Context, route Route, userID, sandboxType string) (*bsspb.EnsureRunningResponse, error) {
	conn, err := Connection(route.GRPCEndpoint)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+strings.TrimSpace(route.ServiceToken))
	result := new(bsspb.EnsureRunningResponse)
	err = conn.Invoke(ctx, "/blade.sandbox.v1.LifecycleService/Lookup", &bsspb.EnsureRunningRequest{UserId: userID, SandboxType: sandboxType}, result)
	return result, err
}
