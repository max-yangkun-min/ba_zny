package sandboxmetrics

import (
	"context"
	"errors"
	"os"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
)

// BSSClient reads sandbox inventory and resource samples from the service that
// owns Docker. BA never connects to Docker to build the admin load panel.
type BSSClient struct {
	conn  *grpc.ClientConn
	token string
	node  string
}

func NewBSS(node string) (*BSSClient, error) {
	target := strings.TrimSpace(os.Getenv("BLADE_SERVICE_SANDBOX_URL"))
	token := strings.TrimSpace(os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN"))
	if target == "" || token == "" {
		return nil, errors.New("sandbox service telemetry is not configured")
	}
	conn, err := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return nil, err
	}
	return &BSSClient{conn: conn, token: token, node: node}, nil
}

func (c *BSSClient) Close() { _ = c.conn.Close() }

func (c *BSSClient) Collect(ctx context.Context) ([]Container, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+c.token)
	resp, err := bsspb.NewTelemetryServiceClient(c.conn).ListSandboxes(ctx, &bsspb.ListSandboxesRequest{HostId: c.node, Limit: 1000})
	if err != nil {
		return nil, err
	}
	items := make([]Container, 0, len(resp.GetSandboxes()))
	now := time.Now().UTC()
	for _, item := range resp.GetSandboxes() {
		cpu, mem := item.GetCpuCoresUsed(), uint64(max(item.GetMemoryBytes(), 0))
		sampledAt := now
		if timestamp := item.GetSampledAt(); timestamp != nil {
			sampledAt = timestamp.AsTime()
		}
		items = append(items, Container{ID: item.GetSandboxId(), UserID: item.GetUserId(), Persistent: item.GetPersistent(), Sample: Sample{
			ID: Opaque(item.GetSandboxId()), State: item.GetState(), SampledAt: sampledAt,
			CPU: &cpu, Memory: &mem,
		}})
	}
	return items, nil
}
