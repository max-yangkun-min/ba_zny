package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func TestInputModelAdmissionRejectsBeforePersistenceAndRecoversAcceptedReceipt(t *testing.T) {
	d, _ := dispatchFixture(t)
	ctx := context.Background()
	q := d.business
	q.access = func(context.Context, string, string) (string, error) { return "owner", nil }
	calls := 0
	var validation error = &modelcatalog.SelectionError{Model: "missing"}
	q.validateModel = func(_ context.Context, id socketiogateway.Identity, sid string, model *string) error {
		calls++
		if id.UserID != "u" || sid != "s1" {
			t.Fatalf("wrong identity %+v %s", id, sid)
		}
		return validation
	}
	handler := q.handlers()["chat:append"]
	payload := map[string]any{"session_id": "s1", "client_request_id": "model-request", "message": "original", "options": map[string]any{"model": "provider-a::flash"}}
	call := func() map[string]any {
		t.Helper()
		value, err := handler(ctx, socketiogateway.Identity{UserID: "u"}, []any{payload})
		if err != nil {
			t.Fatal(err)
		}
		return value.(map[string]any)
	}
	for _, temporary := range []bool{false, true} {
		if temporary {
			validation = errors.New("catalogue offline")
		}
		ack := call()
		want := "rejected"
		if temporary {
			want = "error"
		}
		if ack["status"] != want {
			t.Fatalf("ack=%v", ack)
		}
		receipt, err := q.store.Prepared(ctx, "s1", "model-request")
		if err != nil || receipt.Status != "not_found" {
			t.Fatalf("rejected receipt %+v %v", receipt, err)
		}
		snapshot, err := q.store.Snapshot(ctx, "s1")
		if err != nil || len(snapshot.Items) != 0 {
			t.Fatalf("rejection was persisted %+v %v", snapshot, err)
		}
	}
	validation = nil
	if ack := call(); ack["status"] != "ok" {
		t.Fatal(ack)
	}
	receipt, _ := q.store.Prepared(ctx, "s1", "model-request")
	if receipt.Status != "accepted" {
		t.Fatal(receipt)
	}
	validation = &modelcatalog.SelectionError{Model: "removed"}
	before := calls
	if ack := call(); ack["status"] != "ok" {
		t.Fatal(ack)
	}
	recovered, _ := q.store.Prepared(ctx, "s1", "model-request")
	if calls != before || receipt.ItemID != recovered.ItemID {
		t.Fatalf("accepted retry revalidated/duplicated: calls=%d before=%d %+v", calls, before, recovered)
	}
	payload["message"] = "changed"
	if ack := call(); ack["status"] != "conflict" {
		t.Fatalf("changed intent escaped conflict: %v", ack)
	}
	if calls != before {
		t.Fatal("conflicting accepted request consulted catalogue")
	}
	q.access = func(context.Context, string, string) (string, error) { return "viewer", nil }
	if ack, err := q.handlers()["chat:append"](ctx, socketiogateway.Identity{UserID: "other"}, []any{payload}); err != nil || ack.(map[string]any)["code"] != "access_denied" {
		t.Fatalf("receipt bypassed authorization: %v %v", ack, err)
	}
}

func TestLegacyQueuedInputModelAdmissionCoversBusyAndPaused(t *testing.T) {
	for _, running := range []bool{false, true} {
		t.Run(map[bool]string{true: "running", false: "paused"}[running], func(t *testing.T) {
			c, d := chatRuntimeFixture(t)
			ctx := context.Background()
			c.business.control = func(context.Context, string) (runnerControlState, error) {
				if running {
					return runnerControlState{Status: "running", Source: "runner", RunID: "active"}, nil
				}
				return runnerControlState{Status: "completed"}, nil
			}
			if !running {
				_, err := d.business.store.Pause(ctx, "s1", true, nil, false)
				if err != nil {
					t.Fatal(err)
				}
			}
			calls := 0
			c.business.validateModel = func(_ context.Context, _ socketiogateway.Identity, _ string, model *string) error {
				calls++
				if model == nil || *model != "missing" {
					t.Fatalf("lost explicit model %v", model)
				}
				return &modelcatalog.SelectionError{Model: *model}
			}
			payload := map[string]any{"session_id": "s1", "client_request_id": "legacy-model", "message": "input", "model": "missing", "queue_when_running": !running}
			v, err := c.handlers()["chat:send"](ctx, socketiogateway.Identity{UserID: "u"}, []any{payload})
			if err != nil {
				t.Fatal(err)
			}
			result, err := v.(socketiogateway.PendingBusiness).Wait()
			if err != nil || result.(map[string]any)["status"] != "rejected" || calls != 1 {
				t.Fatalf("legacy accepted invalid model: %v %v calls=%d", result, err, calls)
			}
			snapshot, _ := d.business.store.Snapshot(ctx, "s1")
			if len(snapshot.Items) != 0 {
				t.Fatal("invalid legacy input queued")
			}
		})
	}
}

func TestInputModelSelectionUsesExactIDsAndImplicitDefault(t *testing.T) {
	catalog := `{"default":"provider-a::flash","models":[{"id":"provider-a::flash"},{"id":"blocked"}],"unavailableModelIds":["blocked"]}`
	for _, tc := range []struct {
		name, model  string
		explicit, ok bool
	}{
		{"explicit", "provider-a::flash", true, true}, {"trimmed", " provider-a::flash ", true, true}, {"bound", "provider-a::flash", false, true}, {"default", "", false, true}, {"empty-explicit", " ", true, false}, {"missing-binding", "removed", false, false}, {"wire-name", "flash", true, false}, {"blocked", "blocked", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := modelcatalog.ValidateSelection(catalog, tc.model, tc.explicit)
			if (err == nil) != tc.ok {
				t.Fatalf("selection err=%v", err)
			}
		})
	}
}

func TestUnavailableProviderCatalogueIsRetryableRatherThanModelMissing(t *testing.T) {
	err := modelcatalog.ValidateSelection(`{"default":"provider-a::flash","models":[{"id":"provider-a::flash"}],"unavailableProviderIds":["provider-a"]}`, "provider-a::flash", true)
	var rejected *modelcatalog.SelectionError
	if err == nil || errors.As(err, &rejected) {
		t.Fatalf("provider outage became a valid/missing model: %v", err)
	}
	err = modelcatalog.ValidateSelection(`{"default":"","models":[],"unavailableProviderIds":["provider-a"]}`, "", false)
	if err == nil || errors.As(err, &rejected) {
		t.Fatalf("missing default during provider outage became permanent: %v", err)
	}
}

func TestInputModelAdmissionRetainedReplayBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, preview, want string
		previewFails        bool
		checks              int
	}{
		{name: "recorded_playback", preview: `{"replay":true}`, want: "ok"},
		{name: "mismatch", preview: `{"mismatch":{"expected_message":"recorded"}}`, want: "decision_required"},
		{name: "continue_live", preview: `{"replay":false}`, want: "rejected", checks: 1},
		{name: "unknown_preview", preview: `{}`, want: "rejected", checks: 1},
		{name: "preview_failure", previewFails: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, _ := dispatchFixture(t)
			q := d.business
			ctx := context.Background()
			if _, err := q.store.DB.Exec(`UPDATE sessions SET replay_state='{"status":"replay"}'`); err != nil {
				t.Fatal(err)
			}
			q.access = func(context.Context, string, string) (string, error) { return "owner", nil }
			previews, checks := 0, 0
			q.replay = func(_ context.Context, _ any, out any) error {
				previews++
				if tc.previewFails {
					return errors.New("preview unavailable")
				}
				return json.Unmarshal([]byte(tc.preview), out)
			}
			q.validateModel = func(context.Context, socketiogateway.Identity, string, *string) error {
				checks++
				return &modelcatalog.SelectionError{Model: "removed"}
			}
			payload := map[string]any{"session_id": "s1", "client_request_id": "replay-request", "message": "recorded", "options": map[string]any{"model": "removed"}}
			call := func() (any, error) {
				return q.handlers()["chat:append"](ctx, socketiogateway.Identity{UserID: "u"}, []any{payload})
			}
			result, err := call()
			if tc.previewFails {
				if err == nil {
					t.Fatal("preview failure bypassed admission")
				}
			} else if err != nil || result.(map[string]any)["status"] != tc.want {
				t.Fatalf("result=%v err=%v", result, err)
			}
			receipt, err := q.store.Prepared(ctx, "s1", "replay-request")
			if err != nil {
				t.Fatal(err)
			}
			if previews != 1 || checks != tc.checks {
				t.Fatalf("previews=%d checks=%d", previews, checks)
			}
			if tc.want != "ok" {
				snapshot, err := q.store.Snapshot(ctx, "s1")
				if err != nil || receipt.Status != "not_found" || len(snapshot.Items) != 0 {
					t.Fatalf("nonaccepted persisted: %+v %+v %v", receipt, snapshot, err)
				}
				return
			}
			if receipt.Status != "accepted" {
				t.Fatal(receipt)
			}
			q.replay = func(context.Context, any, any) error { t.Fatal("accepted retry re-previewed"); return nil }
			if value, err := call(); err != nil || value.(map[string]any)["status"] != "ok" {
				t.Fatalf("retry=%v %v", value, err)
			}
			payload["message"] = "changed"
			if value, err := call(); err != nil || value.(map[string]any)["status"] != "conflict" {
				t.Fatalf("conflict=%v %v", value, err)
			}
			if checks != 0 {
				t.Fatal("accepted replay retry revalidated model")
			}
		})
	}
}

func TestInputModelAnonymousIdentity(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "SQLite", true: "PostgreSQL"}[pg], func(t *testing.T) {
			var db *sql.DB
			var err error
			if pg {
				endpoint := os.Getenv("BLADE_TEST_POSTGRES_URL")
				if endpoint == "" {
					t.Skip("BLADE_TEST_POSTGRES_URL not configured")
				}
				admin, e := sql.Open("pgx", endpoint)
				if e != nil {
					t.Fatal(e)
				}
				defer admin.Close()
				schema := fmt.Sprintf("model_admission_%d", time.Now().UnixNano())
				if _, e = admin.Exec("CREATE SCHEMA " + schema); e != nil {
					t.Fatal(e)
				}
				defer admin.Exec("DROP SCHEMA " + schema + " CASCADE")
				parsed, e := url.Parse(endpoint)
				if e != nil {
					t.Fatal(e)
				}
				query := parsed.Query()
				query.Set("search_path", schema)
				parsed.RawQuery = query.Encode()
				db, err = sql.Open("pgx", parsed.String())
			} else {
				db, err = sql.Open("sqlite", ":memory:")
			}
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			for _, statement := range []string{
				`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT)`,
				`CREATE TABLE anonymous_sessions(session_id TEXT PRIMARY KEY,created_by TEXT)`,
				`CREATE TABLE user_api_keys(id TEXT PRIMARY KEY,user_id TEXT,plaintext TEXT,key_prefix TEXT,managed BOOLEAN NOT NULL,created_at TEXT NOT NULL,revoked_at TEXT)`,
				`CREATE TABLE user_preferences(user_id TEXT,key TEXT,value TEXT,updated_at TEXT,PRIMARY KEY(user_id,key))`,
			} {
				if _, err = db.Exec(statement); err != nil {
					t.Fatal(err)
				}
			}
			sid := "00112233-4455-4677-8899-aabbccddeeff"
			identity := socketiogateway.Identity{UserID: "anonymous-" + sid, Token: "ba-anonymous-" + sid}
			exec := func(query string, args ...any) {
				t.Helper()
				if _, e := db.Exec(query, args...); e != nil {
					t.Fatal(e)
				}
			}
			exec(`INSERT INTO sessions VALUES($1,$2)`, sid, identity.UserID)
			exec(`INSERT INTO anonymous_sessions VALUES($1,'creator')`, sid)
			put := func(id, token, prefix, stamp string, managed bool, revoked any) {
				exec(`INSERT INTO user_api_keys VALUES($1,'creator',$2,$3,$4,$5,$6)`, id, token, prefix, managed, stamp, revoked)
			}
			put("manual", "sk-blade-v3-manual", "sk-blade-v3-", "2026-11-13", false, nil)
			put("managed-old", "sk-blade-v3-old", "sk-blade-v3-", "2026-11-10", true, nil)
			put("managed-new", "sk-blade-v3-new", "sk-blade-v3-", "2026-11-12", true, nil)
			put("revoked", "sk-blade-v3-revoked", "sk-blade-v3-", "2026-11-14", true, "2026-11-14")
			put("legacy", "sk-blade-v2-legacy", "sk-blade-v2-", "2026-11-15", true, nil)
			exec(`INSERT INTO user_api_keys VALUES('missing','creator',NULL,'sk-blade-v3-',TRUE,'2026-11-16',NULL)`)
			calls := 0
			service := modelcatalog.NewService(newCatalogStore(t), func(_ context.Context, scope modelcatalog.Scope) (string, error) {
				calls++
				if scope.UserID != "creator" || scope.Header["X-User-ID"] != "creator" || scope.Token != "sk-blade-v3-new" {
					t.Fatal("model identity or credential selection mismatch")
				}
				return `{"default":"m","models":[{"id":"m"}]}`, nil
			})
			h := NewRuntimeConfigHandler(userprefs.NewStore(db, pg), service, nil)
			model := "m"
			validate := h.inputModelValidator(nil)
			ctx := context.Background()
			for _, stage := range []struct{ revoke, token string }{
				{token: "sk-blade-v3-new"},
				{revoke: "managed-new", token: "sk-blade-v3-old"},
				{revoke: "managed-old", token: "sk-blade-v3-manual"},
				{revoke: "manual", token: ""},
			} {
				if stage.revoke != "" {
					exec(`UPDATE user_api_keys SET revoked_at='revoked' WHERE id=$1`, stage.revoke)
				}
				user, token, err := h.inputModelIdentity(ctx, identity, sid)
				if err != nil || user != "creator" || token != stage.token {
					t.Fatalf("creator identity or credential selection mismatch after revoking %q", stage.revoke)
				}
				if err := validate(ctx, identity, sid, &model); err != nil || calls != 1 {
					t.Fatalf("creator catalogue was not reused: calls=%d err=%v", calls, err)
				}
			}
			// Python intentionally has no final tie-breaker. Either equally ranked
			// key is valid; do not add a different deterministic preference in Go.
			put("tie-a", "sk-blade-v3-tie-a", "sk-blade-v3-", "2026-11-17", true, nil)
			put("tie-b", "sk-blade-v3-tie-b", "sk-blade-v3-", "2026-11-17", true, nil)
			_, tied, tieErr := h.inputModelIdentity(ctx, identity, sid)
			if tieErr != nil || (tied != "sk-blade-v3-tie-a" && tied != "sk-blade-v3-tie-b") {
				t.Fatal("PAT tie policy mismatch")
			}
			if _, _, err = h.inputModelIdentity(ctx, identity, "another"); err == nil {
				t.Fatal("cross-session model identity elevation")
			}
			exec(`DELETE FROM anonymous_sessions`)
			if err = validate(ctx, identity, sid, &model); err == nil || calls != 1 {
				t.Fatal("unregistered anonymous session reached cached model catalogue")
			}
			normal := socketiogateway.Identity{UserID: "normal", Token: "normal-token"}
			user, token, err := h.inputModelIdentity(ctx, normal, sid)
			if err != nil || user != normal.UserID || token != normal.Token {
				t.Fatal("ordinary identity changed")
			}
		})
	}
}

func TestInputModelAnonymousQueueRejectsColdCatalogueAfterCredentialRevocation(t *testing.T) {
	d, _ := dispatchFixture(t)
	q := d.business
	ctx := context.Background()
	sid := "00112233-4455-4677-8899-aabbccddeeff"
	identity := socketiogateway.Identity{UserID: "anonymous-" + sid, Token: "ba-anonymous-" + sid}
	for _, statement := range []string{
		`CREATE TABLE anonymous_sessions(session_id TEXT PRIMARY KEY,created_by TEXT)`,
		`CREATE TABLE user_api_keys(id TEXT PRIMARY KEY,user_id TEXT,plaintext TEXT,key_prefix TEXT,managed BOOLEAN,created_at TEXT,revoked_at TEXT)`,
		`CREATE TABLE user_preferences(user_id TEXT,key TEXT,value TEXT,updated_at TEXT,PRIMARY KEY(user_id,key))`,
		`INSERT INTO user_api_keys VALUES('preferred','creator','sk-blade-v3-test','sk-blade-v3-',TRUE,'2026-11-13',NULL)`,
	} {
		if _, err := q.store.DB.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := q.store.DB.Exec(`UPDATE sessions SET id=$1,user_id=$2 WHERE id='s1'`, sid, identity.UserID); err != nil {
		t.Fatal(err)
	}
	if _, err := q.store.DB.Exec(`INSERT INTO anonymous_sessions VALUES($1,'creator')`, sid); err != nil {
		t.Fatal(err)
	}
	catalogStore := newCatalogStore(t)
	service := modelcatalog.NewService(catalogStore, func(_ context.Context, scope modelcatalog.Scope) (string, error) {
		if scope.UserID != "creator" {
			t.Fatal("catalogue used anonymous identity")
		}
		if scope.Token == "" {
			return "", errors.New("provider requires credential")
		}
		return `{"default":"m","models":[{"id":"m"}]}`, nil
	})
	h := NewRuntimeConfigHandler(userprefs.NewStore(q.store.DB, false), service, nil)
	q.validateModel = h.inputModelValidator(nil)
	q.access = func(context.Context, string, string) (string, error) { return "owner", nil }
	payload := map[string]any{"session_id": sid, "client_request_id": "accepted-anonymous", "message": "hello", "options": map[string]any{"model": "m"}}
	call := func() map[string]any {
		t.Helper()
		v, err := q.handlers()["chat:append"](ctx, identity, []any{payload})
		if err != nil {
			t.Fatal(err)
		}
		return v.(map[string]any)
	}
	if call()["status"] != "ok" {
		t.Fatal("authorized anonymous model not accepted")
	}
	if _, err := q.store.DB.Exec(`UPDATE user_api_keys SET revoked_at='revoked'`); err != nil {
		t.Fatal(err)
	}
	if call()["status"] != "ok" {
		t.Fatal("accepted receipt revalidated")
	}
	// A new probe must use the current creator credential even after a warm admission.
	if _, err := catalogStore.DB.Exec(`DELETE FROM model_catalog_cache`); err != nil {
		t.Fatal(err)
	}
	payload["client_request_id"] = "after-revocation"
	if call()["code"] != "model_catalog_unavailable" {
		t.Fatal("revoked credential fell back to capability")
	}
	receipt, err := q.store.Prepared(ctx, sid, "after-revocation")
	snapshot, snapshotErr := q.store.Snapshot(ctx, sid)
	if err != nil || snapshotErr != nil || receipt.Status != "not_found" || len(snapshot.Items) != 1 {
		t.Fatal("rejected anonymous request persisted")
	}
}
