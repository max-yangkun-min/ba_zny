package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func adminIdentity(t *testing.T, userID string) consoleIdentity {
	return func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
		return userID, &bladeauth.Claims{}, nil
	}
}

func adminHandler(t *testing.T, admin bool, upstream adminModelUpstream) http.Handler {
	t.Helper()
	return (&AdminModelConfigHandler{
		Identity: adminIdentity(t, "u1"),
		Admin: func(context.Context, string, *bladeauth.Claims) (bool, error) {
			return admin, nil
		},
		Upstream: upstream,
	}).Handler()
}

func TestAdminModelConfigForwardsMethodPathAndBody(t *testing.T) {
	var gotMethod, gotPath string
	var gotBody []byte
	handler := adminHandler(t, true, func(_ context.Context, method, path string, body []byte, _ map[string]string) (int, []byte, error) {
		gotMethod, gotPath, gotBody = method, path, body
		return http.StatusOK, []byte(`{"items":[]}`), nil
	})

	request := httptest.NewRequest(http.MethodPut, adminModelConfigPrefix+"/providers/provider-1", strings.NewReader(`{"name":"x"}`))
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if gotMethod != http.MethodPut || gotPath != "/providers/provider-1" {
		t.Fatalf("method=%q path=%q", gotMethod, gotPath)
	}
	if string(gotBody) != `{"name":"x"}` {
		t.Fatalf("body=%s", gotBody)
	}
	if recorder.Body.String() != `{"items":[]}` {
		t.Fatalf("payload not passed through: %s", recorder.Body.String())
	}
}

func TestAdminModelConfigRejectsNonAdmin(t *testing.T) {
	called := false
	handler := adminHandler(t, false, func(context.Context, string, string, []byte, map[string]string) (int, []byte, error) {
		called = true
		return http.StatusOK, nil, nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, adminModelConfigPrefix, nil))

	if recorder.Code != http.StatusForbidden {
		t.Fatalf("status=%d", recorder.Code)
	}
	if called {
		t.Fatal("upstream must not be reached for a non-admin caller")
	}
}

func TestAdminModelConfigRelaysClientErrors(t *testing.T) {
	// A validation failure belongs to the caller; the Python body explains it.
	handler := adminHandler(t, true, func(context.Context, string, string, []byte, map[string]string) (int, []byte, error) {
		return http.StatusUnprocessableEntity, []byte(`{"detail":"固定密钥模式必须填写 API Key"}`), nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, adminModelConfigPrefix+"/providers", strings.NewReader("{}")))

	if recorder.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status=%d", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), "固定密钥模式") {
		t.Fatalf("body=%s", recorder.Body.String())
	}
}

func TestAdminModelConfigHidesUpstreamFailures(t *testing.T) {
	handler := adminHandler(t, true, func(context.Context, string, string, []byte, map[string]string) (int, []byte, error) {
		return http.StatusInternalServerError, []byte("traceback: secret"), nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, adminModelConfigPrefix, nil))

	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("status=%d", recorder.Code)
	}
	if strings.Contains(recorder.Body.String(), "secret") {
		t.Fatalf("upstream detail leaked: %s", recorder.Body.String())
	}
}

func TestAdminModelConfigLimitsBody(t *testing.T) {
	handler := adminHandler(t, true, func(context.Context, string, string, []byte, map[string]string) (int, []byte, error) {
		t.Fatal("oversized body must be rejected before forwarding")
		return 0, nil, nil
	})
	huge := io.NopCloser(strings.NewReader(strings.Repeat("a", maxAdminModelBody+10)))
	request := httptest.NewRequest(http.MethodPost, adminModelConfigPrefix+"/providers", huge)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status=%d", recorder.Code)
	}
}

func TestAdminModelConfigReportsAdminCheckFailure(t *testing.T) {
	handler := (&AdminModelConfigHandler{
		Identity: adminIdentity(t, "u1"),
		Admin: func(context.Context, string, *bladeauth.Claims) (bool, error) {
			return false, errors.New("db down")
		},
		Upstream: func(context.Context, string, string, []byte, map[string]string) (int, []byte, error) {
			t.Fatal("must not forward when the admin check fails")
			return 0, nil, nil
		},
	}).Handler()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, adminModelConfigPrefix, nil))
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("status=%d", recorder.Code)
	}
}

func TestAdminModelConfigKeepsBarePathSlashless(t *testing.T) {
	// Python registered the bare route as `@router.get("")`; a trailing slash
	// would trigger a 307 the relay does not follow.
	var gotPath string
	handler := adminHandler(t, true, func(_ context.Context, _ string, path string, _ []byte, _ map[string]string) (int, []byte, error) {
		gotPath = path
		return http.StatusOK, []byte(`{}`), nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, adminModelConfigPrefix, nil))
	if gotPath != "" {
		t.Fatalf("bare path forwarded as %q, want empty", gotPath)
	}
}

func TestAdminModelConfigForwardsCallerIdentity(t *testing.T) {
	var gotHeaders map[string]string
	handler := adminHandler(t, true, func(_ context.Context, _ string, _ string, _ []byte, headers map[string]string) (int, []byte, error) {
		gotHeaders = headers
		return http.StatusOK, []byte(`{}`), nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, adminModelConfigPrefix, nil))
	if gotHeaders["X-Blade-User-ID"] != "u1" {
		t.Fatalf("user header=%v", gotHeaders)
	}
}

func TestAdminModelConfigRelaysProbeRoutes(t *testing.T) {
	// The probe router lives under the same public prefix, so the catch-all must
	// forward it instead of letting it fall through to a Python 404.
	var gotPath string
	handler := adminHandler(t, true, func(_ context.Context, _ string, path string, _ []byte, _ map[string]string) (int, []byte, error) {
		gotPath = path
		return http.StatusAccepted, []byte(`{"run_id":"r1"}`), nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, adminModelConfigPrefix+"/probe-runs", strings.NewReader("{}")))
	if gotPath != "/probe-runs" {
		t.Fatalf("probe path=%q", gotPath)
	}
	// Probe creation answers 202 and the caller needs that verbatim.
	if recorder.Code != http.StatusAccepted {
		t.Fatalf("status=%d", recorder.Code)
	}
}

func TestAdminModelConfigPreservesAcceptedStatus(t *testing.T) {
	// Web clients start a probe run and then poll it; collapsing 202 to 200 or
	// to an error loses the run id.
	handler := adminHandler(t, true, func(context.Context, string, string, []byte, map[string]string) (int, []byte, error) {
		return http.StatusAccepted, []byte(`{"run_id":"r1"}`), nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, adminModelConfigPrefix+"/probe-runs", strings.NewReader("{}")))
	if recorder.Code != http.StatusAccepted {
		t.Fatalf("status=%d", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), "r1") {
		t.Fatalf("body=%s", recorder.Body.String())
	}
}

func TestAdminModelConfigPreservesEscapedModelIDs(t *testing.T) {
	// A model id may contain ? or #; the decoded path would turn it into a query
	// or fragment and address the wrong model.
	cases := map[string]string{
		"/api/admin/model-config/models/a%3Fb": "/models/a%3Fb",
		"/api/admin/model-config/models/a%23b": "/models/a%23b",
	}
	for target, want := range cases {
		var gotPath string
		handler := adminHandler(t, true, func(_ context.Context, _ string, path string, _ []byte, _ map[string]string) (int, []byte, error) {
			gotPath = path
			return http.StatusOK, []byte(`{}`), nil
		})
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodDelete, target, nil))
		if gotPath != want {
			t.Fatalf("%s forwarded as %q, want %q", target, gotPath, want)
		}
	}
}

func TestAdminModelConfigPreservesTrailingSlash(t *testing.T) {
	// nginx accepts the trailing-slash spelling; Python answers it with a
	// redirect, which the caller should see rather than a 502.
	var gotPath string
	handler := adminHandler(t, true, func(_ context.Context, _ string, path string, _ []byte, _ map[string]string) (int, []byte, error) {
		gotPath = path
		return http.StatusTemporaryRedirect, nil, nil
	})
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, adminModelConfigPrefix+"/providers/", nil))
	if gotPath != "/providers/" {
		t.Fatalf("path=%q", gotPath)
	}
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("3xx must not be relayed as success: status=%d", recorder.Code)
	}
}

func TestAdminForwardHeadersCarryRoleGrants(t *testing.T) {
	// A role-granted administrator has no user_admins row, so the forwarded
	// claims must carry the role or Python's repeated check rejects them.
	isAdmin := false
	cases := []struct {
		name    string
		claims  *bladeauth.Claims
		wantKey string
		wantVal string
	}{
		{"is_admin true", &bladeauth.Claims{IsAdmin: boolPtr(true)}, "X-Blade-Platform-Admin", "true"},
		{"is_admin false stays three-state", &bladeauth.Claims{IsAdmin: &isAdmin}, "X-Blade-Platform-Admin", "false"},
		{"role", &bladeauth.Claims{Role: "admin"}, "X-Blade-User-Role", "admin"},
		{"roles", &bladeauth.Claims{Roles: []string{"admin", "ops"}}, "X-Blade-User-Roles", "admin,ops"},
		{"email", &bladeauth.Claims{Email: "a@b.c"}, "X-Blade-User-Email", "a@b.c"},
	}
	for _, c := range cases {
		headers := adminForwardHeaders("u1", c.claims)
		if headers[c.wantKey] != c.wantVal {
			t.Errorf("%s: %s = %q, want %q", c.name, c.wantKey, headers[c.wantKey], c.wantVal)
		}
	}
	if headers := adminForwardHeaders("u1", nil); headers["X-Blade-User-ID"] != "u1" {
		t.Errorf("nil claims must still identify the caller: %v", headers)
	}
	// No administration signal at all must leave the three-state claim absent.
	headers := adminForwardHeaders("u1", &bladeauth.Claims{})
	if _, ok := headers["X-Blade-Platform-Admin"]; ok {
		t.Errorf("absent claim must not be sent: %v", headers)
	}
}

func boolPtr(v bool) *bool { return &v }
