package pluginconfig

import (
	"context"
	"strings"
	"testing"
)

func TestMiniappSecretEncryptionIsolationClear(t *testing.T) {
	s, _, _ := fixture(t)
	ctx := context.Background()
	if e := s.SetMiniappSecret(ctx, "search", "token", "private-token", []string{"http://search.intra:80"}); e != nil {
		t.Fatal(e)
	}
	var cipher string
	if e := s.DB.QueryRow(`SELECT ciphertext FROM plugin_configuration WHERE org_id='__miniapp__'`).Scan(&cipher); e != nil || strings.Contains(cipher, "private-token") {
		t.Fatal(cipher, e)
	}
	if v, e := s.MiniappSecret(ctx, "search", "token"); e != nil || v.Value != "private-token" {
		t.Fatal(v, e)
	}
	if v, e := s.MiniappSecret(ctx, "other", "token"); e != nil || v.Value != "" {
		t.Fatal(v, e)
	}
	if e := s.SetMiniappSecret(ctx, "search", "token", "changed", []string{"http://search.intra:80"}); e != nil {
		t.Fatal(e)
	}
	if v, e := s.MiniappSecret(ctx, "search", "token"); e != nil || v.Value != "changed" {
		t.Fatal(v, e)
	}
	if e := s.SetMiniappSecret(ctx, "search", "token", "", []string{"http://search.intra:80"}); e != nil {
		t.Fatal(e)
	}
	if v, e := s.MiniappSecret(ctx, "search", "token"); e != nil || v.Value != "" {
		t.Fatal(v, e)
	}
}

func TestMiniappSecretDestinationApproval(t *testing.T) {
	s, _, _ := fixture(t)
	ctx := context.Background()
	if err := s.SetMiniappSecret(ctx, "search", "token", "private", []string{"https://old.intra:443"}); err != nil {
		t.Fatal(err)
	}
	c, err := s.MiniappSecret(ctx, "search", "token")
	if err != nil {
		t.Fatal(err)
	}
	if c.Status([]string{"https://old.intra:443"}) != "filled" || c.Status([]string{"https://new.intra:443"}) != "changed" || c.Status([]string{"https://old.intra:443", "https://new.intra:443"}) != "changed" {
		t.Fatal("destination approval")
	}
	if (MiniappCredential{Value: "unbound"}).Status([]string{"https://old.intra:443"}) != "changed" {
		t.Fatal("unbound reused")
	}
}

func TestMiniappSecretTrimsOuterWhitespace(t *testing.T) {
	s, _, _ := fixture(t)
	ctx := context.Background()
	if err := s.SetMiniappSecret(ctx, "search", "token", " \ttrimmed-token\r\n ", []string{"https://service.intra:443"}); err != nil {
		t.Fatal(err)
	}
	c, err := s.MiniappSecret(ctx, "search", "token")
	if err != nil || c.Value != "trimmed-token" {
		t.Fatal("secret must match the outgoing header", err)
	}
	if err = s.SetMiniappSecret(ctx, "search", "token", "inside\nnewline", nil); err == nil {
		t.Fatal("internal newline accepted")
	}
}
