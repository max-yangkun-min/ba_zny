package pluginconfig

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestBuiltinMailReconnectReplacesOneAccountPerBrandAndRedactsCode(t *testing.T) {
	ctx := context.Background()
	s, _, alice := fixture(t)
	for _, brand := range []struct{ name, email, next string }{
		{"qq-mail", "alice@qq.com", "bob@qq.com"},
		{"netease-mail", "alice@163.com", "bob@126.com"},
	} {
		c, err := LoadConnectorContract("../../../../builtin/connectors/" + brand.name)
		if err != nil {
			t.Fatal(err)
		}
		name := "connector.builtin." + brand.name
		for _, account := range []string{brand.email, brand.next} {
			config, err := s.Update(ctx, alice, name, "personal", c, Update{Set: []SetOperation{{"/email", account}, {"/authorization_code", "private-test-code"}}})
			if err != nil {
				t.Fatal(err)
			}
			public, _ := json.Marshal(config)
			if strings.Contains(string(public), "private-test-code") {
				t.Fatal("authorization code echoed")
			}
			invocation, err := s.LoadInvocationConfig(ctx, alice, name, c)
			if err != nil || invocation.Credentials["email"] != account || invocation.Credentials["authorization_code"] != "private-test-code" {
				t.Fatalf("invocation=%+v err=%v", invocation, err)
			}
			current, err := s.BeginConnection(ctx, alice, name, "digest", invocation.PersonalRevision)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.SaveConnection(ctx, alice, name, current, nil, account, true); err != nil {
				t.Fatal(err)
			}
		}
		stored, err := s.ReadConnection(ctx, alice, name)
		if err != nil || stored.AccountLabel != brand.next {
			t.Fatal(stored, err)
		}
		var count int
		if err := s.DB.QueryRow(`SELECT COUNT(*) FROM connector_connection WHERE owner_id='alice' AND connector_id=?`, name).Scan(&count); err != nil || count != 1 {
			t.Fatal("duplicate brand connection", count, err)
		}
		bob, err := s.ReadConnection(ctx, Identity{OrgID: alice.OrgID, UserID: "bob"}, name)
		if err != nil || bob.Status != "disconnected" {
			t.Fatal("mail connection leaked across users", bob, err)
		}
	}
	var count int
	if err := s.DB.QueryRow(`SELECT COUNT(*) FROM connector_connection WHERE owner_id='alice'`).Scan(&count); err != nil || count != 2 {
		t.Fatal("brands cannot coexist", count, err)
	}
}
