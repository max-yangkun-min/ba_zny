package feishu

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
)

func TestLocalSelectionConsultsSWRecoveryInsteadOfGuessingPermission(t *testing.T) {
	for _, mode := range []string{"automatic", "manual", "enable", "unsupported"} {
		t.Run(mode, func(t *testing.T) {
			b, id := setup(t)
			fakeSW(t, b, nil)
			enable(t, b, id)
			calls := 0
			fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
				calls++
				if r.URL.Path != "/v1/connections/sw-alice/authorization-plans" {
					t.Error("wrong recovery authority")
				}
				requirements := []any{}
				if mode != "unsupported" {
					requirements = append(requirements, map[string]any{"connection_id": "sw-alice", "app_id": "", "capabilities": []string{"contacts_search"}, "identity": "user", "mode": mode, "scopes": []string{"contact:user:search"}, "required_scopes": []string{"contact:user:search"}, "next_action": "由应用所有者处理"})
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"recovery_requirements": requirements})
			})
			err := b.CheckTool(context.Background(), id, "contacts_search", nil)
			var requirement *capabilityAuthorizationRequired
			if err == nil || errors.As(err, &requirement) != (mode != "unsupported") || calls != 1 {
				t.Fatal(err, calls)
			}
			if requirement != nil {
				r := requirement.ConnectorAuthorization()
				if r["mode"] != mode || r["operation"] != "contacts_search" || r["identity"] != "user" {
					t.Fatal(r)
				}
			}
			calls = 0
			err = b.CheckTool(context.Background(), id, "messages_read_status", nil)
			if err == nil || errors.As(err, &requirement) || calls != 0 {
				t.Fatal("unsupported operation asked for consent", err, calls)
			}
		})
	}
}
