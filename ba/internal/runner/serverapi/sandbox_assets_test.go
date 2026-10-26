package serverapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
)

func TestPublishSandboxAssetsCarriesExpectedPlacementWithoutNodeCredential(t *testing.T) {
	var reached atomic.Bool
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Store(true)
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		var body map[string]any
		if err := json.Unmarshal(data, &body); err != nil {
			t.Error(err)
			return
		}
		if r.URL.Path != "/internal/runner/publish-sandbox-assets" || body["user_id"] != "owner" || body["session_id"] != "session" || body["expected_grpc_endpoint"] != "a:19090" || body["expected_node_id"] != "a" || body["expected_generation"] != float64(7) {
			t.Error("asset request lost the pinned placement")
		}
		if strings.Contains(string(data), "node-only-secret") {
			t.Error("node credential entered the request body")
		}
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	}))
	defer backend.Close()
	client, err := New(backend.URL, []byte(strings.Repeat("k", 32)))
	if err != nil {
		t.Fatal(err)
	}
	err = client.PublishSandboxAssets(context.Background(), Lookup{SessionID: "session", UserID: "owner"}, sandboxcluster.Route{NodeID: "a", Generation: 7, GRPCEndpoint: "a:19090", ServiceToken: "node-only-secret"})
	if err != nil || !reached.Load() {
		t.Fatalf("publication request failed: %v", err)
	}
}
