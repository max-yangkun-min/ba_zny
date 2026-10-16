package pluginconfig

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func TestConnectionIsUserScopedEncryptedAndUniqueAcrossReconnect(t *testing.T) {
	ctx := context.Background()
	s, contract, alice := fixture(t)
	_, err := s.DB.Exec(`CREATE TABLE IF NOT EXISTS connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`)
	if err != nil {
		t.Fatal(err)
	}
	update(t, s, contract, alice, "personal", SetOperation{"/password", "test-password"})
	first, err := s.BeginConnection(ctx, alice, "demo", "digest", 1)
	if err != nil {
		t.Fatal(err)
	}
	if first.Status == "connected" {
		t.Fatal("saving config must not establish a connection")
	}
	if err := s.SaveConnection(ctx, alice, "demo", first, map[string]any{"cookie": "sid=session-secret"}, "Alice", true); err != nil {
		t.Fatal(err)
	}
	connected, err := s.ReadConnection(ctx, alice, "demo")
	if err != nil || connected.Status != "connected" || connected.State["cookie"] != "sid=session-secret" {
		t.Fatal(connected, err)
	}
	var ciphertext string
	if err := s.DB.QueryRow(`SELECT state_ciphertext FROM connector_connection`).Scan(&ciphertext); err != nil || strings.Contains(ciphertext, "session-secret") {
		t.Fatal("plaintext persisted", err)
	}
	public, _ := json.Marshal(connected)
	if strings.Contains(string(public), "session-secret") {
		t.Fatal("private state appeared in public status")
	}
	bob, err := s.ReadConnection(ctx, Identity{OrgID: alice.OrgID, UserID: "bob"}, "demo")
	if err != nil || bob.Status != "disconnected" || len(bob.State) != 0 {
		t.Fatal("cross-user state", bob, err)
	}
	update(t, s, contract, alice, "personal", SetOperation{"/password", "replacement"})
	if err := s.SaveConnection(ctx, alice, "demo", connected, nil, "Alice", true); !errors.Is(err, ErrConflict) {
		t.Fatal("old config was reused", err)
	}
	second, err := s.BeginConnection(ctx, alice, "demo", "digest", 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SaveConnection(ctx, alice, "demo", first, nil, "old", true); !errors.Is(err, ErrConflict) {
		t.Fatal("late result accepted", err)
	}
	var count int
	_ = s.DB.QueryRow(`SELECT COUNT(*) FROM connector_connection WHERE owner_id='alice' AND connector_id='demo'`).Scan(&count)
	if count != 1 {
		t.Fatal("multiple connections", count)
	}
	if err := s.ClearConnection(ctx, alice, "demo"); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveConnection(ctx, alice, "demo", second, nil, "late", true); !errors.Is(err, ErrConflict) {
		t.Fatal("deleted connection resurrected", err)
	}
	cleared, _ := s.ReadConnection(ctx, alice, "demo")
	if cleared.Status != "disconnected" || len(cleared.State) != 0 {
		t.Fatal(cleared)
	}
}

func TestDisconnectRevokesUniqueConnectionAcrossOrganizations(t *testing.T) {
	ctx := context.Background()
	s, contract, alice := fixture(t)
	if _, err := s.DB.Exec(`CREATE TABLE IF NOT EXISTS connector_connection(owner_id TEXT,connector_id TEXT,org_id TEXT,package_digest TEXT,config_revision BIGINT,revision BIGINT,status TEXT,state_ciphertext TEXT,account_label TEXT,verified_at TEXT,PRIMARY KEY(owner_id,connector_id))`); err != nil {
		t.Fatal(err)
	}
	connect := func(id Identity) *Connection {
		t.Helper()
		update(t, s, contract, id, "personal", SetOperation{"/password", "test-only"})
		current, err := s.BeginConnection(ctx, id, "demo", "digest", 1)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.SaveConnection(ctx, id, "demo", current, map[string]any{"cookie": "private-test-only"}, "Account", true); err != nil {
			t.Fatal(err)
		}
		current, err = s.ReadConnection(ctx, id, "demo")
		if err != nil {
			t.Fatal(err)
		}
		return current
	}
	previous := connect(alice)
	bob := Identity{OrgID: alice.OrgID, UserID: "bob"}
	connect(bob)
	changed := Identity{OrgID: "another-org", UserID: alice.UserID}
	if err := s.ClearConnection(ctx, changed, "demo"); err != nil {
		t.Fatal(err)
	}
	restored, err := s.ReadConnection(ctx, alice, "demo")
	if err != nil || restored.Status != "disconnected" || len(restored.State) != 0 {
		t.Fatal("old organization restored the connection", restored, err)
	}
	if err := s.SaveConnection(ctx, alice, "demo", previous, nil, "late", true); !errors.Is(err, ErrConflict) {
		t.Fatal("late result restored old organization", err)
	}
	var count int
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM plugin_configuration WHERE owner_id=? AND plugin_id='demo' AND scope='personal'`, alice.UserID).Scan(&count); err != nil || count != 0 {
		t.Fatal("old personal configuration retained", count, err)
	}
	other, err := s.ReadConnection(ctx, bob, "demo")
	if err != nil || other.Status != "connected" {
		t.Fatal("another user's connection revoked", other, err)
	}
}

func TestConnectionOnlyCiphertextRequiresOriginalKeys(t *testing.T) {
	s, _, id := fixture(t)
	current, err := s.BeginConnection(context.Background(), id, "connector.personal.public", "digest", 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SaveConnection(context.Background(), id, "connector.personal.public", current, map[string]any{"token": "private-state-only"}, "Alice", true); err != nil {
		t.Fatal(err)
	}
	base := t.TempDir()
	if _, err := New(context.Background(), s.DB, filepath.Join(base, "missing-secrets"), filepath.Join(base, "missing-control")); !errors.Is(err, ErrRestore) {
		t.Fatalf("missing-key restore not detected: %v", err)
	}
}
