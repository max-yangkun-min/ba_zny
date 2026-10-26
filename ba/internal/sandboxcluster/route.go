package sandboxcluster

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"golang.org/x/sync/singleflight"
)

type Route struct {
	NodeID        string `json:"nodeId"`
	Generation    int64  `json:"generation"`
	GRPCEndpoint  string `json:"grpcEndpoint"`
	PanelEndpoint string `json:"panelEndpoint"`
	PublishHost   string `json:"publishHost"`
	ServiceToken  string `json:"serviceToken"`
}

var client = &http.Client{Timeout: 5 * time.Second, Transport: NewHTTPTransport()}
var cache = newRouteCache(4096)
var lookups singleflight.Group

func Enabled() bool { return strings.TrimSpace(os.Getenv("BLADE_SANDBOX_CLUSTER_URL")) != "" }

func Resolve(ctx context.Context, userID string) (Route, error) {
	if err := ctx.Err(); err != nil {
		return Route{}, err
	}
	if !Enabled() {
		target := strings.TrimSpace(os.Getenv("BLADE_SERVICE_SANDBOX_URL"))
		if target == "" {
			return Route{}, errors.New("sandbox service address is not configured")
		}
		return Route{GRPCEndpoint: target}, nil
	}
	if route, ok := cache.get(userID, time.Now()); ok {
		return route, nil
	}

	// One producer per user survives individual waiter cancellation. This makes
	// overlapping old/new responses impossible even after TTL/capacity eviction.
	result := lookups.DoChan(userID, func() (any, error) {
		if route, ok := cache.get(userID, time.Now()); ok {
			return route, nil
		}
		lookupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		return resolveUncached(lookupCtx, userID)
	})
	select {
	case <-ctx.Done():
		return Route{}, ctx.Err()
	case answer := <-result:
		if answer.Err != nil {
			return Route{}, answer.Err
		}
		return answer.Val.(Route), nil
	}
}

func resolveUncached(ctx context.Context, userID string) (Route, error) {

	token := strings.TrimSpace(os.Getenv("BLADE_OS_SERVICE_TOKEN"))
	if token == "" {
		return Route{}, errors.New("BSS cluster requires OS service token")
	}
	body, _ := json.Marshal(map[string]any{"user_id": userID, "allocate": true})
	endpoint := strings.TrimRight(os.Getenv("BLADE_SANDBOX_CLUSTER_URL"), "/") + "/api/v1/sandbox-cluster/resolve"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return Route{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return Route{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Route{}, fmt.Errorf("BSS placement unavailable: HTTP %d", resp.StatusCode)
	}
	var route Route
	if err := json.NewDecoder(resp.Body).Decode(&route); err != nil {
		return Route{}, err
	}
	if route.NodeID == "" || route.GRPCEndpoint == "" || route.PanelEndpoint == "" || route.ServiceToken == "" {
		return Route{}, errors.New("incomplete BSS placement")
	}
	route = cache.put(userID, route, time.Now())
	return route, nil
}
