package feishu

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
)

func TestLocalSelectionConsultsSWRecoveryInsteadOfGuessingPermission(t *testing.T) {
	for _, mode := range []string{"automatic", "manual", "enable", "ready"} {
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
				if mode != "ready" {
					requirements = append(requirements, map[string]any{"connection_id": "sw-alice", "app_id": "", "capabilities": []string{"contacts_search"}, "identity": "user", "mode": mode, "scopes": []string{"contact:user:search"}, "required_scopes": []string{"contact:user:search"}, "next_action": "由应用所有者处理"})
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"recovery_requirements": requirements})
			})
			err := b.CheckTool(context.Background(), id, "contacts_search", nil)
			var requirement *capabilityAuthorizationRequired
			if (err == nil) != (mode == "ready") || errors.As(err, &requirement) != (mode != "ready") || calls != 1 {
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

func TestUnselectedCatalogAndBotReadsUseSWPermissions(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	ctx := context.Background()
	c, s, err := b.Read(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	s.Capabilities = nil
	s.OperationCapabilities = map[string]string{"approval_tasks_list": "approval_tasks"}
	if err = b.Save(ctx, id, c, s, ""); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"approval_tasks_list", nil}, {"messages_search", map[string]any{"identity": "bot"}},
		{"messages_get", map[string]any{"identity": "bot"}}, {"messages_list", map[string]any{"identity": "bot", "chat_type": "group"}},
		{"message_resource_download", map[string]any{"identity": "bot"}},
	} {
		if err = b.CheckTool(ctx, id, tc.tool, tc.args); err != nil {
			t.Fatal(tc.tool, err)
		}
	}
	_, after, err := b.Read(ctx, id)
	if err != nil || len(after.Capabilities) != 0 {
		t.Fatal("tool read selected events", after, err)
	}
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusBadGateway) })
	if err = b.CheckTool(ctx, id, "approval_tasks_list", nil); err == nil {
		t.Fatal("unverified upstream failure allowed")
	}
}
