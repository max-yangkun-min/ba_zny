package feishu

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

func freshPending(t *testing.T, b *Broker, id pluginconfig.Identity) {
	t.Helper()
	fakeSW(t, b, nil)
	view, err := b.Authorize(context.Background(), id, "auth:digest", "sk-blade-v3-alice", Action{Action: "app"})
	if err != nil || view["activation_pending"] != true || view["enabled"] != false {
		t.Fatal(view, err)
	}
}

func TestNewActivationIntentSurvivesPreparationFailuresAndReload(t *testing.T) {
	b, id := setup(t)
	freshPending(t, b, id)
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		outcome := map[string]any{"connection_id": "sw-alice", "app_id": "new-app", "connected": true, "phase": "ready", "activation_pending": false, "subscription_state": "paused"}
		if strings.HasSuffix(r.URL.Path, "diagnostics") {
			_ = json.NewEncoder(w).Encode(map[string]any{"connection": outcome})
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["action"] == "finish" {
			outcome["error"] = map[string]any{"code": "PLATFORM_IDENTITY_MISMATCH"}
		}
		_ = json.NewEncoder(w).Encode(outcome)
	})
	ctx := context.Background()
	for _, action := range []string{"plan", "check", "poll", "cancel", "user", "permissions", "authorize", "finish"} {
		view, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: action})
		if err != nil || view["activation_pending"] != true || view["enabled"] != false || view["subscription_state"] != "paused" {
			t.Fatalf("%s: %v %v", action, view, err)
		}
	}
	rebuilt := NewBroker(b.Store, b.SuperWork)
	view, err := rebuilt.View(ctx, id, "")
	if err != nil || view["activation_pending"] != true {
		t.Fatal(view, err)
	}
	diagnostic, err := rebuilt.Diagnostics(ctx, id, "")
	connection, _ := diagnostic["connection"].(map[string]any)
	if err != nil || connection["activation_pending"] != true || connection["enabled"] != false {
		t.Fatal(diagnostic, err)
	}
	raw, _ := json.Marshal(diagnostic)
	if strings.Contains(string(raw), "sk-blade") {
		t.Fatal("PAT exposed")
	}
	_, state, err := rebuilt.Read(ctx, id)
	if err != nil || !state.ActivationPending || state.Enabled {
		t.Fatal(state, err)
	}
}

func TestSuccessfulFinishConsumesActivationIntentAndRespectsExplicitDisable(t *testing.T) {
	for _, mode := range []string{"default", "enabled", "disabled"} {
		t.Run(mode, func(t *testing.T) {
			b, id := setup(t)
			freshPending(t, b, id)
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "PATCH" {
					t.Error("activation must not resume a paused subscription")
				}
				w.Write([]byte(`{"connection_id":"sw-alice","app_id":"new-app","connected":true,"phase":"ready","subscription_state":"paused","activation_pending":true}`))
			})
			action := Action{Action: "finish"}
			if mode != "default" {
				enabled := mode == "enabled"
				action.Enable = &enabled
			}
			view, err := b.Authorize(context.Background(), id, "auth:digest", "", action)
			if err != nil || view["activation_pending"] != false || view["enabled"] != (mode != "disabled") || view["subscription_state"] != "paused" {
				t.Fatal(view, err)
			}
			_, state, err := b.Read(context.Background(), id)
			if err != nil || state.ActivationPending {
				t.Fatal(state, err)
			}
		})
	}
}

func TestDisableAndRemovalClearPendingWithoutRevivingLegacyBindings(t *testing.T) {
	b, id := setup(t)
	freshPending(t, b, id)
	ctx := context.Background()
	if err := b.Disconnect(ctx, id); err != nil {
		t.Fatal(err)
	}
	view, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "poll"})
	if err != nil || view["activation_pending"] != false || view["enabled"] != false {
		t.Fatal(view, err)
	}
	// Decode an actual old state with the field absent; no inferred activation.
	connection, _, err := b.Read(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	delete(connection.State, "activation_pending")
	if err := b.Store.SaveConnection(ctx, id, Name, connection, connection.State, "", false); err != nil {
		t.Fatal(err)
	}
	view, err = b.View(ctx, id, "")
	if err != nil || view["activation_pending"] != false || view["enabled"] != false {
		t.Fatal(view, err)
	}
	connection, state, err := b.Read(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	state.ActivationPending = true
	if err := b.Save(ctx, id, connection, state, ""); err != nil {
		t.Fatal(err)
	}
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/disconnect") {
			w.Write([]byte(`{"disconnected":true}`))
			return
		}
		w.Write([]byte(`{"capabilities":[],"activation_pending":true}`))
	})
	view, err = b.Authorize(ctx, id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"})
	if err != nil || view["activation_pending"] != false {
		t.Fatal(view, err)
	}
	_, state, err = b.Read(ctx, id)
	if err != nil || state.ActivationPending || state.ConnectionID != "" {
		t.Fatal(state, err)
	}
}

func TestLateFinishCannotRestoreClearedActivationIntent(t *testing.T) {
	for _, outcome := range []string{"success", "structured_failure", "not_connected"} {
		t.Run(outcome, func(t *testing.T) {
			b, id := setup(t)
			freshPending(t, b, id)
			entered, release := make(chan struct{}), make(chan struct{})
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				close(entered)
				<-release
				result := map[string]any{"connection_id": "sw-alice", "connected": true, "phase": "ready", "activation_pending": true}
				if outcome == "not_connected" {
					result["connected"] = false
				}
				if outcome == "structured_failure" {
					result["error"] = map[string]any{"code": "PLATFORM_IDENTITY_MISMATCH"}
				}
				_ = json.NewEncoder(w).Encode(result)
			})
			views, errs := make(chan View, 1), make(chan error, 1)
			go func() {
				view, err := b.Authorize(context.Background(), id, "auth:digest", "", Action{Action: "finish"})
				views <- view
				errs <- err
			}()
			<-entered
			if err := b.Disconnect(context.Background(), id); err != nil {
				t.Fatal(err)
			}
			close(release)
			view, err := <-views, <-errs
			if outcome != "success" {
				if (err == nil) != (outcome == "structured_failure") || view["activation_pending"] != false || view["enabled"] != false {
					t.Fatal(view, err)
				}
			} else if !errors.Is(err, pluginconfig.ErrConflict) {
				t.Fatal("late finish bypassed CAS", err)
			}
			_, state, err := b.Read(context.Background(), id)
			if err != nil || state.ActivationPending || state.Enabled {
				t.Fatal(state, err)
			}
		})
	}
}

func TestNewConnectionReusingAppStillStartsPendingAnd404ClearsIt(t *testing.T) {
	b, id := setup(t)
	oldRemovalBinding(t, b, id)
	ctx := context.Background()
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/disconnect"):
			w.Write([]byte(`{"disconnected":true}`))
		case r.URL.Path == "/v1/feishu/catalog":
			w.Write([]byte(`{"capabilities":[]}`))
		default:
			w.Write([]byte(`{"connection_id":"sw-new","app_id":"old-app","connected":true,"phase":"ready"}`))
		}
	})
	removed, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "remove", ExpectedConnectionID: "sw-alice"})
	if err != nil || removed["activation_pending"] != false {
		t.Fatal(removed, err)
	}
	view, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "app"})
	if err != nil || view["activation_pending"] != true || view["enabled"] != false || view["app_id"] != "old-app" || view["connection_id"] != "sw-new" {
		t.Fatal(view, err)
	}
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/feishu/catalog" {
			w.Write([]byte(`{"capabilities":[],"activation_pending":true}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		w.Write([]byte(`{"detail":"gone"}`))
	})
	view, err = b.View(ctx, id, "")
	if err != nil || view["activation_pending"] != false || view["connection_id"] != nil {
		t.Fatal(view, err)
	}
	_, state, err := b.Read(ctx, id)
	if err != nil || state.ActivationPending || state.ConnectionID != "" {
		t.Fatal(state, err)
	}
}

func TestResumingAbandonedUnboundConnectionStartsPendingActivation(t *testing.T) {
	b, id := setup(t)
	ctx := context.Background()
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"connection_id":"sw-abandoned","app_id":"","connected":false,"phase":"app","authorization_url":"https://open.feishu.cn/page/cli?user_code=first","selected_capabilities":["bot_send","user_search","user_read_group"]}`))
	})
	if _, err := b.Authorize(ctx, id, "auth:digest", "sk-blade-v3-alice", Action{Action: "authorize"}); err != nil {
		t.Fatal(err)
	}
	// Simulate an abandoned pre-activation binding whose pending flag was cleared or absent before app association.
	connection, state, err := b.Read(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	state.ActivationPending = false
	state.Enabled = false
	state.AppID = ""
	if err := b.Save(ctx, id, connection, state, ""); err != nil {
		t.Fatal(err)
	}
	view, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "authorize", Capabilities: []string{"bot_send"}})
	if err != nil || view["activation_pending"] != true || view["enabled"] != false {
		t.Fatal(view, err)
	}
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"connection_id":"sw-abandoned","app_id":"cli_bound","connected":true,"phase":"ready","selected_capabilities":["bot_send","user_search","user_read_group"]}`))
	})
	polled, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "poll"})
	if err != nil || polled["activation_pending"] != true {
		t.Fatal(polled, err)
	}
	finished, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "finish"})
	if err != nil || finished["activation_pending"] != false || finished["enabled"] != true {
		t.Fatal(finished, err)
	}
	_, state, err = b.Read(ctx, id)
	if err != nil || state.ActivationPending || !state.Enabled || state.AppID != "cli_bound" || len(state.Capabilities) != 3 {
		t.Fatal(state, err)
	}
	// Once bound and disabled, supplementary authorize must not re-arm initial activation.
	if err := b.Disconnect(ctx, id); err != nil {
		t.Fatal(err)
	}
	supplement, err := b.Authorize(ctx, id, "auth:digest", "", Action{Action: "authorize", Capabilities: []string{"user_search"}})
	if err != nil || supplement["activation_pending"] != false || supplement["enabled"] != false {
		t.Fatal(supplement, err)
	}
}
