package feishu

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

func oldRemovalBinding(t *testing.T, b *Broker, id pluginconfig.Identity) {
	t.Helper()
	fakeSW(t, b, nil)
	enable(t, b, id)
	c, state, err := b.read(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	state.AppID, state.AccountLabel, state.CatalogRevision = "old-app", "old-label", "old-directory"
	state.Capabilities = []string{"bot_send", "docs_old"}
	state.OperationCapabilities = map[string]string{"docs_old": "docs_old"}
	if err := b.save(context.Background(), id, c, state, state.AccountLabel); err != nil {
		t.Fatal(err)
	}
}

func assertRemovedBinding(t *testing.T, b *Broker, id pluginconfig.Identity, view View) {
	t.Helper()
	c, s, err := b.read(context.Background(), id)
	if err != nil || c.Status != "disconnected" || c.AccountLabel != "" || c.VerifiedAt != "" || s.Enabled || s.ConnectionID != "" || s.AppID != "" || s.AccountLabel != "" || s.CatalogRevision != "" || len(s.Capabilities) != 0 || len(s.OperationCapabilities) != 0 || s.PAT != "sk-blade-v3-alice" {
		t.Fatal("old binding was not fully cleared", c, s, err)
	}
	raw, _ := json.Marshal(view)
	if view["phase"] != "disconnected" || view["connected"] != false || view["enabled"] != false || view["user_authorized"] != false || view["delivery_bound"] != false || strings.Contains(string(raw), "old-app") || strings.Contains(string(raw), "old-label") || strings.Contains(string(raw), "old-directory") || strings.Contains(string(raw), "sk-blade") || view["connection_id"] != nil || view["attempt_id"] != nil || view["current_step"] != nil {
		t.Fatal("fresh view retained an old identity", view)
	}
	if _, _, _, _, err := b.Routing(context.Background(), id, false); err == nil {
		t.Fatal("removed binding remained executable")
	}
}

func TestRemoveClearsOwnedBindingAndExplicitReconnectUsesFreshID(t *testing.T) {
	b, id := setup(t)
	oldRemovalBinding(t, b, id)
	var removed, created atomic.Int32
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/connections/sw-alice/disconnect":
			if r.Method != "POST" {
				t.Error("wrong removal method", r.Method)
			}
			removed.Add(1)
			w.Write([]byte(`{"disconnected":true}`))
		case "/v1/feishu/catalog":
			w.Write([]byte(`{"capabilities":[],"selected_capabilities":[],"catalog_revision":"fresh","app_id":"old-app","label":"old-label","attempt_id":"old-attempt","current_step":{"id":"old"}}`))
		case "/v1/connections":
			created.Add(1)
			w.Write([]byte(`{"connection_id":"sw-new","phase":"disconnected"}`))
		case "/v1/connections/sw-new/authorization-attempts":
			w.Write([]byte(`{"connection_id":"sw-new","app_id":"new-app","phase":"app_ready","selected_capabilities":["bot_send"],"operations":[{"id":"docs_new","capability_id":"docs_new"}]}`))
		default:
			t.Error("unexpected SW route", r.Method, r.URL.Path)
		}
	})
	ctx := context.Background()
	if err := b.Disconnect(ctx, id); err != nil {
		t.Fatal(err)
	}
	if removed.Load() != 0 {
		t.Fatal("disabling BA removed the SW connection")
	}
	view, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"})
	if err != nil {
		t.Fatal(err)
	}
	assertRemovedBinding(t, b, id, view)
	if created.Load() != 0 || removed.Load() != 1 {
		t.Fatal("remove implicitly created a new connection")
	}
	if _, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"}); err != nil || removed.Load() != 1 {
		t.Fatal("retry after confirmed removal repeated mutation", err)
	}
	if _, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "app"}); err != nil {
		t.Fatal(err)
	}
	_, state, err := b.read(ctx, id)
	if err != nil || created.Load() != 1 || state.ConnectionID != "sw-new" || state.AppID != "new-app" || state.Enabled || len(state.Capabilities) != 0 || state.PAT != "sk-blade-v3-alice" || state.OperationCapabilities["docs_old"] != "" {
		t.Fatal("reconnect inherited old authority or lost its PAT", state, err)
	}
	if _, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"}); !errors.Is(err, pluginconfig.ErrConflict) || removed.Load() != 1 {
		t.Fatal("old removal retry deleted a new binding", err)
	}
}

func TestRemove404AndView404UseFullCleanupEvenIfCatalogFails(t *testing.T) {
	for _, action := range []string{"remove", "view"} {
		t.Run(action, func(t *testing.T) {
			b, id := setup(t)
			oldRemovalBinding(t, b, id)
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v1/feishu/catalog" {
					w.WriteHeader(503)
					w.Write([]byte(`{"detail":"private"}`))
					return
				}
				w.WriteHeader(404)
				w.Write([]byte(`{"detail":"gone","trace_id":"trace-gone"}`))
			})
			var view View
			var err error
			if action == "remove" {
				view, err = b.Authorize(context.Background(), id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"})
			} else {
				view, err = b.View(context.Background(), id, "")
			}
			if err != nil || view["catalog_unavailable"] != true {
				t.Fatal("confirmed deletion was hidden by a catalog outage", view, err)
			}
			assertRemovedBinding(t, b, id, view)
		})
	}
}

func TestRemovalFailureKeepsBindingAndUnknownOutcomeRetriesOriginalID(t *testing.T) {
	for _, outcome := range []string{"503", "unconfirmed", "structured-error", "dropped"} {
		t.Run(outcome, func(t *testing.T) {
			b, id := setup(t)
			oldRemovalBinding(t, b, id)
			var calls atomic.Int32
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/v1/feishu/catalog" {
					w.Write([]byte(`{"capabilities":[]}`))
					return
				}
				if r.URL.Path != "/v1/connections/sw-alice/disconnect" {
					t.Error("removal created/replaced a connection", r.URL.Path)
				}
				n := calls.Add(1)
				if n > 1 {
					w.WriteHeader(404)
					w.Write([]byte(`{"detail":"gone"}`))
					return
				}
				switch outcome {
				case "503":
					w.WriteHeader(503)
					w.Write([]byte(`{"detail":"private"}`))
				case "unconfirmed":
					w.Write([]byte(`{"disconnected":false}`))
				case "structured-error":
					w.Write([]byte(`{"disconnected":true,"error":{"code":"DISCONNECT_INCOMPLETE"}}`))
				case "dropped":
					connection, _, _ := w.(http.Hijacker).Hijack()
					connection.Close()
				}
			})
			before, _, _ := b.read(context.Background(), id)
			if _, err := b.Authorize(context.Background(), id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"}); err == nil {
				t.Fatal("unconfirmed removal cleared local authority")
			}
			after, state, err := b.read(context.Background(), id)
			if err != nil || after.Revision != before.Revision || !state.Enabled || state.AppID != "old-app" || state.ConnectionID != "sw-alice" || len(state.Capabilities) != 2 || len(state.OperationCapabilities) != 1 {
				t.Fatal("failure changed local binding", state, err)
			}
			view, err := b.Authorize(context.Background(), id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"})
			if err != nil || calls.Load() != 2 {
				t.Fatal("safe retry of the original ID failed", err)
			}
			assertRemovedBinding(t, b, id, view)
		})
	}
}

func TestLateRemoveCannotClearNewBinding(t *testing.T) {
	b, id := setup(t)
	oldRemovalBinding(t, b, id)
	entered, release := make(chan struct{}), make(chan struct{})
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.Write([]byte(`{"disconnected":true}`))
	})
	done := make(chan error, 1)
	go func() {
		_, err := b.Authorize(context.Background(), id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"})
		done <- err
	}()
	<-entered
	c, _, err := b.read(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if err = b.save(context.Background(), id, c, &State{ConnectionID: "sw-new", AppID: "new-app", PAT: "sk-blade-v3-alice", Enabled: true, Capabilities: []string{"bot_send"}}, "new-label"); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; !errors.Is(err, pluginconfig.ErrConflict) {
		t.Fatal("late removal overwrote a new binding", err)
	}
	_, state, err := b.read(context.Background(), id)
	if err != nil || state.ConnectionID != "sw-new" || state.AppID != "new-app" || !state.Enabled {
		t.Fatal("new binding was lost", state, err)
	}
}
