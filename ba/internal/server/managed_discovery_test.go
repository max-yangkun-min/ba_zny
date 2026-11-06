package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Retain a second local, cached source alongside the real Store-owned Feishu
// binding. The gateway and runner client below use their production handlers.
type managedDiscoveryCatalog struct{ *sessionmcp.Store }

func (s managedDiscoveryCatalog) List(ctx context.Context, id sessionmcp.Identity) ([]sessionmcp.Entry, error) {
	entries, err := s.Store.List(ctx, id)
	return append(entries, sessionmcp.Entry{ID: "plugin:other/tools", Description: "Other tools", Status: "可用"}), err
}

func (s managedDiscoveryCatalog) CachedTools(ctx context.Context, id sessionmcp.Identity, source string) ([]*mcp.Tool, bool, error) {
	if source == "plugin:other/tools" {
		return []*mcp.Tool{{Name: "echo", InputSchema: map[string]any{"type": "object"}}}, true, nil
	}
	return s.Store.CachedTools(ctx, id, source)
}

func TestManagedDiscoveryFailurePreservesOtherSourcesAndPlatformSearch(t *testing.T) {
	for _, fault := range []int32{http.StatusUnauthorized, http.StatusForbidden, http.StatusServiceUnavailable, -1} {
		t.Run(strconv.Itoa(int(fault)), func(t *testing.T) {
			f := managedFiles(t)
			f.mcpFault.Store(fault)
			entries, err := f.store.List(context.Background(), sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"})
			if err != nil || len(entries) != 1 || !entries[0].IsolateDiscoveryFailure {
				t.Fatal("managed admission did not supply its trusted discovery policy", entries, err)
			}
			d := sessionmcp.NewDispatcher(managedDiscoveryCatalog{f.store}, sessionmcp.HTTPConnector)
			defer d.Close()
			mux := http.NewServeMux()
			mux.Handle("POST /api/internal/runner/plugins/{operation}", &pluginDispatchHandler{DB: f.store.DB, Store: f.store, Dispatcher: d})
			gateway := httptest.NewServer(mux)
			defer gateway.Close()
			client, err := serverapi.New(gateway.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			client.EnablePluginGateway(gateway.URL)
			lookup := serverapi.Lookup{SessionID: "alice-one", UserID: "alice", EffectiveMode: "executing"}
			sources, err := client.LazyTools(context.Background(), lookup, nil)
			if err != nil {
				t.Fatal("SW failure blocked the runner's global tool catalog", err)
			}
			sw, other, platform := false, false, false
			for _, source := range sources {
				switch {
				case source.ID == "plugin:"+feishu.Name+"/feishu":
					sw = source.Status == "暂时不可用" && len(source.Tools) == 0
				case source.ID == "plugin:other/tools":
					other = len(lazytools.Search(sources, "plugin:other/tools/echo", 1)) == 1
				case strings.HasPrefix(source.ID, "platform:") && len(source.Tools) > 0:
					platform = platform || len(lazytools.Search(sources, source.Tools[0].Tool, 1)) == 1
				}
			}
			raw, _ := json.Marshal(sources)
			if !sw || !other || !platform || strings.Contains(string(raw), "sk-blade-v3-private") || f.mcpRequests.Load() == 0 || f.toolCalls.Load() != 0 || f.uploads.Load() != 0 {
				t.Fatal("catalog did not isolate the real SW HTTP failure", sw, other, platform)
			}
			connection, err := f.config.ReadConnection(context.Background(), pluginconfig.Identity{OrgID: "org", UserID: "alice"}, feishu.Name)
			if err != nil || connection.Status != "connected" || connection.State["pat"] != "sk-blade-v3-private" || connection.State["enabled"] != true || connection.State["connection_id"] != "sw-alice" || connection.State["app_id"] != "app-current" {
				t.Fatal("discovery failure revoked the owned binding", connection, err)
			}
			// No reauthorization, local enablement, or frozen-catalog reset is needed
			// after the same service and credentials recover.
			f.mcpFault.Store(0)
			sources, err = client.LazyTools(context.Background(), lookup, nil)
			if err != nil {
				t.Fatal("SW recovery was not retried on the next search", err)
			}
			recovered := false
			for _, source := range sources {
				if source.ID == "plugin:"+feishu.Name+"/feishu" {
					recovered = source.Status == "可用" && len(source.Tools) == 3
				}
			}
			if !recovered {
				t.Fatal("SW did not recover with its original binding", sources)
			}
		})
	}
}
