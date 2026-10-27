package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestBrowserCredentialResolvesToSameSubjectPersistentPAT(t *testing.T) {
	for _, presented := range []string{"verified-user-jwt", "sk-blade-v3-web-session"} {
		t.Run(presented, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/pat/v3/default":
					if r.Header.Get("Authorization") != "Bearer "+presented {
						t.Error("wrong browser credential")
					}
					w.Write([]byte(`{"token":"sk-blade-v3-persistent"}`))
				case "/api/v1/pat/userinfo":
					if r.Header.Get("Authorization") != "Bearer sk-blade-v3-persistent" {
						t.Error("wrong PAT verification")
					}
					w.Write([]byte(`{"sub":"oauth-alice","typ":"pat"}`))
				default:
					t.Error(r.URL.Path)
				}
			}))
			defer server.Close()
			token, e := userPATResolver(server.URL)(context.Background(), presented, "oauth-alice")
			if e != nil || token != "sk-blade-v3-persistent" {
				t.Fatal(token, e)
			}
		})
	}
}
func TestBrowserPATResolverRejectsIdentityDriftSessionPATAndOversizedResponse(t *testing.T) {
	for _, tc := range []struct {
		name, token, subject, typ string
		oversized                 bool
	}{
		{name: "other subject", token: "sk-blade-v3-persistent", subject: "oauth-bob", typ: "pat"},
		{name: "web session", token: "sk-blade-v3-web-transient", subject: "oauth-alice", typ: "pat"},
		{name: "service", token: "sk-blade-v3-persistent", subject: "oauth-alice", typ: "service"},
		{name: "oversized", oversized: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.oversized {
					w.Write([]byte(strings.Repeat("x", 17<<10)))
					return
				}
				if strings.HasSuffix(r.URL.Path, "default") {
					json.NewEncoder(w).Encode(map[string]string{"token": tc.token})
					return
				}
				json.NewEncoder(w).Encode(map[string]string{"sub": tc.subject, "typ": tc.typ})
			}))
			defer server.Close()
			token, e := userPATResolver(server.URL)(context.Background(), "verified-jwt", "oauth-alice")
			if e == nil || token != "" {
				t.Fatal("unsafe token accepted", token, e)
			}
			if strings.Contains(e.Error(), tc.token) && tc.token != "" {
				t.Fatal("token leaked")
			}
		})
	}
}
func TestBrowserPATResolverNeverFollowsCredentialRedirect(t *testing.T) {
	var reached atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { reached.Store(true) }))
	defer other.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	if _, e := userPATResolver(server.URL)(context.Background(), "verified-jwt", "alice"); e == nil || reached.Load() {
		t.Fatal("credential redirected", e)
	}
}
