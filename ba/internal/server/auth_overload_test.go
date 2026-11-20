package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

func TestAllAuthExitsPreserveOverloadAndCookieContract(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusTooManyRequests, http.StatusServiceUnavailable} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Retry-After", "120")
				w.Header().Add("Set-Cookie", "session=; Max-Age=0")
				w.Header().Set("X-Unrelated", "must-not-forward")
				w.WriteHeader(status)
				_, _ = w.Write([]byte(`{"detail":"auth upstream unavailable"}`))
			}))
			defer upstream.Close()
			client, err := authtest.NewClient(upstream.URL, upstream.Client())
			if err != nil {
				t.Fatal(err)
			}
			database := sessionHandlerDB(t)
			plugin := &pluginDispatchHandler{Identity: func(ctx context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
				user, err := client.UserID(ctx, r)
				return user, nil, err
			}}
			never := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				t.Fatal("business handler ran after authentication rejection")
			})
			for name, tc := range map[string]struct {
				handler http.Handler
				path    string
			}{
				"collection middleware":  {auth.RequireAuthenticated(client, never), "/api/test"},
				"session middleware":     {auth.RequireReadableSession(client, database, never), "/api/sessions/owned/messages"},
				"query token middleware": {auth.RequireReadableSessionWithQueryToken(client, database, never), "/api/sessions/owned/messages?token=fixture"},
				"session list":           {NewSessionHandler(database, client), "/api/sessions"},
				"session detail":         {NewSessionHandler(database, client), "/api/sessions/owned"},
				"search":                 {NewSearchHandler(nil, client, ""), "/api/search?q=fixture"},
				"plugin mentions":        {plugin, "/api/plugin-mentions/mentions"},
			} {
				t.Run(name, func(t *testing.T) {
					response := httptest.NewRecorder()
					response.Header().Set("Access-Control-Expose-Headers", "X-Trace")
					tc.handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, tc.path, strings.NewReader(`{}`)))
					if response.Code != status || response.Header().Get("Retry-After") != "120" ||
						response.Header().Get("Set-Cookie") != "session=; Max-Age=0" ||
						response.Header().Get("Access-Control-Expose-Headers") != "X-Trace, Retry-After" ||
						response.Header().Get("X-Unrelated") != "" ||
						!strings.Contains(response.Body.String(), `"detail":"auth upstream unavailable"`) {
						t.Fatalf("lost auth response: status=%d headers=%v body=%s", response.Code, response.Header(), response.Body.String())
					}
				})
			}
		})
	}
}
