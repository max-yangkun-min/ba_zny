package sandboxmetrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc/metadata"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type telemetryNode struct {
	ID       string `json:"nodeId"`
	Endpoint string `json:"grpcEndpoint"`
	Token    string `json:"serviceToken"`
}

var discoveryClient = &http.Client{Transport: sandboxcluster.NewHTTPTransport(), Timeout: 5 * time.Second}

func telemetryNodes(ctx context.Context) ([]telemetryNode, error) {
	token := strings.TrimSpace(os.Getenv("BLADE_OS_SERVICE_TOKEN"))
	if token == "" {
		return nil, errors.New("cluster telemetry requires OS service credential")
	}
	endpoint := strings.TrimRight(os.Getenv("BLADE_SANDBOX_CLUSTER_URL"), "/") + "/api/v1/sandbox-cluster/telemetry-nodes"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := discoveryClient.Do(req)
	if err != nil {
		return nil, errors.New("cluster telemetry registry unavailable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("cluster telemetry registry: HTTP %d", resp.StatusCode)
	}
	var result struct {
		Nodes []telemetryNode `json:"nodes"`
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&result); err != nil {
		return nil, errors.New("invalid cluster telemetry registry")
	}
	seen := map[string]bool{}
	for _, n := range result.Nodes {
		if n.ID == "" || n.Endpoint == "" || n.Token == "" || seen[n.ID] {
			return nil, errors.New("invalid cluster telemetry node")
		}
		seen[n.ID] = true
	}
	return result.Nodes, nil
}

// Each sampling round uses current registry credentials. Shared HTTP/2 channels
// avoid reconnecting on each sample; bounded fanout is outside user tool paths.
func collectCluster(ctx context.Context) ([]Container, error) {
	nodes, err := telemetryNodes(ctx)
	if err != nil {
		return nil, err
	}
	results := make([][]Container, len(nodes))
	failures := make([]error, len(nodes))
	semaphore := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, n := range nodes {
		wg.Add(1)
		go func(i int, n telemetryNode) {
			defer wg.Done()
			select {
			case semaphore <- struct{}{}:
				defer func() { <-semaphore }()
			case <-ctx.Done():
				failures[i] = ctx.Err()
				return
			}
			conn, err := sandboxcluster.Connection(n.Endpoint)
			if err != nil {
				failures[i] = fmt.Errorf("BSS node %s: connection unavailable", n.ID)
				return
			}
			callCtx := metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+n.Token)
			response, err := bsspb.NewTelemetryServiceClient(conn).ListSandboxes(callCtx, &bsspb.ListSandboxesRequest{Limit: 1000})
			if err != nil {
				failures[i] = fmt.Errorf("BSS node %s: telemetry unavailable", n.ID)
				return
			}
			results[i] = telemetryContainers(response)
		}(i, n)
	}
	wg.Wait()
	// A partial list must not be presented as the total across the cluster.
	if err := errors.Join(failures...); err != nil {
		return nil, err
	}
	var all []Container
	for _, items := range results {
		all = append(all, items...)
	}
	return all, nil
}
