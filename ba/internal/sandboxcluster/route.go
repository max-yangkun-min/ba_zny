package sandboxcluster

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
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
		route, err := resolveUncached(lookupCtx, userID)
		if err != nil && controlUnavailable(err) {
			if retained, ok := cache.retained(userID); ok {
				return retained, nil
			}
		}
		return route, err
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

type controlHTTPError struct{ status int }

func (e *controlHTTPError) Error() string {
	return fmt.Sprintf("BSS placement unavailable: HTTP %d", e.status)
}
func controlUnavailable(err error) bool {
	var status *controlHTTPError
	if errors.As(err, &status) {
		return status.status >= 500
	}
	var transport *url.Error
	return errors.As(err, &transport) && !errors.Is(err, context.Canceled)
}

func resolveUncached(ctx context.Context, userID string) (Route, error) {
	return resolveRequest(ctx, userID, true)
}

// LookupRoute reads an existing placement without reserving capacity for a
// capability probe. Ordinary execution continues to use Resolve.
func LookupRoute(ctx context.Context, userID string) (Route, error) {
	if !Enabled() {
		return Resolve(ctx, userID)
	}
	if route, ok := cache.get(userID, time.Now()); ok {
		return route, nil
	}
	return resolveRequest(ctx, userID, false)
}

func resolveRequest(ctx context.Context, userID string, allocate bool) (Route, error) {

	token := strings.TrimSpace(os.Getenv("BLADE_OS_SERVICE_TOKEN"))
	if token == "" {
		return Route{}, errors.New("BSS cluster requires OS service token")
	}
	body, _ := json.Marshal(map[string]any{"user_id": userID, "allocate": allocate})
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
		return Route{}, &controlHTTPError{status: resp.StatusCode}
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

// PlacementMissing identifies a read-only lookup's dormant, unassigned state.
func PlacementMissing(err error) bool {
	var missing *controlHTTPError
	return errors.As(err, &missing) && missing.status == http.StatusNotFound
}
