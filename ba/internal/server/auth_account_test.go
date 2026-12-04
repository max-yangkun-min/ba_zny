package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFetchAccountProfile(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/auth/me" || r.Header.Get("Authorization") != "Bearer session-token" {
			t.Error("expected the verified user credential on the account request")
		}
		_, _ = w.Write([]byte(`{"affiliation":"研发部","title":"工程师","phone":"+86 138 1234 5678","email":"user@example.com","groups":["private"]}`))
	}))
	defer upstream.Close()
	profile := fetchAccountProfile(context.Background(), upstream.Client(), upstream.URL, "session-token")
	expected := accountProfile{Affiliation: "研发部", Title: "工程师", Phone: "861****5678", Email: "user@example.com"}
	if profile != expected {
		t.Fatalf("profile = %+v, want %+v", profile, expected)
	}
	serialized, err := json.Marshal(profile)
	if err != nil || strings.Contains(string(serialized), "groups") || strings.Contains(string(serialized), "1234") {
		t.Fatalf("unsafe response: %s (%v)", serialized, err)
	}
}

func TestFetchAccountProfileTimeout(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer upstream.Close()
	client := upstream.Client()
	client.Timeout = 25 * time.Millisecond
	if profile := fetchAccountProfile(context.Background(), client, upstream.URL, "session-token"); profile != (accountProfile{}) {
		t.Fatalf("expected optional details to be absent, got %+v", profile)
	}
}
