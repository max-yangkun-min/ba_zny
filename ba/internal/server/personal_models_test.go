package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/personalmodels"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

func personalFixture(t *testing.T) *personalModelHandlers {
	t.Helper()
	prefs := userSettingsFixture(t)
	_, e := prefs.DB.Exec(`CREATE TABLE personal_models(user_id TEXT,id TEXT,base_url TEXT,model TEXT,context_window INTEGER,encrypted_key BLOB,PRIMARY KEY(user_id,id))`)
	if e != nil {
		t.Fatal(e)
	}
	store, e := personalmodels.New(prefs, bytes.Repeat([]byte("s"), 32))
	if e != nil {
		t.Fatal(e)
	}
	return &personalModelHandlers{store: store, auth: extraAuthClient(t, "alice")}
}
func TestPersonalModelCredentialManagementDoesNotCrossOwners(t *testing.T) {
	// Model configuration moved to /api/users/me/model-config; Go keeps only the
	// encrypted credential, so this covers exactly what the route still owns:
	// a caller cannot replace another owner's key, and no response leaks it.
	h := personalFixture(t)
	handler := h.public()
	created, e := h.store.Create(context.Background(), "alice", personalmodels.Model{
		BaseURL: "https://model.example/v1", Model: "chat", ContextWindow: 8192,
	}, "secret")
	if e != nil {
		t.Fatal(e)
	}

	invalid := call(t, handler, "PUT", personalModelsPath+"/"+created.ID,
		`{"api_key":"has space","base_url":"https://model.example/v1","model":"chat"}`, map[string]string{"model_id": created.ID, "field": "key"})
	if invalid.Code != 422 || strings.Contains(invalid.Body.String(), "has space") {
		t.Fatalf("invalid=%d %s", invalid.Code, invalid.Body)
	}

	// Another user writing the same id creates their own record; alice's
	// credential is untouched. Provider ids are opaque, so this is not a way to
	// reach someone else's key.
	h.auth = extraAuthClient(t, "bob")
	foreign := call(t, handler, "PUT", personalModelsPath+"/"+created.ID,
		`{"api_key":"replacement","base_url":"https://model.example/v1","model":"chat"}`, map[string]string{"model_id": created.ID, "field": "key"})
	if foreign.Code != 200 || strings.Contains(foreign.Body.String(), "replacement") {
		t.Fatalf("foreign write=%d %s", foreign.Code, foreign.Body)
	}
	if _, key, e := h.store.Resolve(context.Background(), "alice", created.ID); e != nil || key != "secret" {
		t.Fatalf("alice key changed: %q %v", key, e)
	}

	// The removed management routes are gone.
	for _, method := range []string{"GET", "POST"} {
		if response := call(t, handler, method, personalModelsPath, "", nil); response.Code != 405 {
			t.Fatalf("%s collection=%d", method, response.Code)
		}
	}
	if response := call(t, handler, "DELETE", personalModelsPath+"/"+created.ID, "", map[string]string{"model_id": created.ID}); response.Code != 405 {
		t.Fatalf("DELETE=%d", response.Code)
	}
}

type personalRoundTrip func(*http.Request) (*http.Response, error)

func (f personalRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestPersonalCompletionUsesStoredOwnerDestinationAndNeverPlatformHeaders(t *testing.T) {
	h := personalFixture(t)
	m, e := h.store.Create(context.Background(), "alice", personalmodels.Model{BaseURL: "https://model.example/v1", Model: "wire-model", ContextWindow: 8192}, "personal-secret")
	if e != nil {
		t.Fatal(e)
	}
	client := llm.PersonalModelHTTP()
	original := client.Transport
	t.Cleanup(func() { client.Transport = original })
	calls := 0
	client.Transport = personalRoundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.String() != "https://model.example/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer personal-secret" || r.Header.Get("X-User-ID") != "" {
			t.Fatalf("wrong outbound destination or credential")
		}
		var body map[string]any
		// The caller names the model it selected. One credential covers every model
		// on the provider, so the stored name must not replace the request's.
		if e := json.NewDecoder(r.Body).Decode(&body); e != nil || body["model"] != "platform-id" {
			t.Fatalf("wire body %v %v", body, e)
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"text/event-stream"}}, Body: io.NopCloser(strings.NewReader("data: result\n\n"))}, nil
	})
	mux := http.NewServeMux()
	h.registerInternal(mux)
	guarded := runnerServiceAuth(bytes.Repeat([]byte("s"), 32), mux)
	path := "/api/internal/runner/personal-models/alice/" + m.ID + "/chat/completions"
	send := func(path, token string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", path, strings.NewReader(`{"model":"platform-id","messages":[{"role":"user","content":"private"}],"stream":true}`))
		r.Header.Set("Authorization", token)
		r.Header.Set("X-User-ID", "platform-user")
		w := httptest.NewRecorder()
		guarded.ServeHTTP(w, r)
		return w
	}
	token := "Bearer " + strings.Repeat("73", 32)
	if w := send(path, ""); w.Code != 401 {
		t.Fatalf("unauth=%d", w.Code)
	}
	if w := send(strings.Replace(path, "/alice/", "/bob/", 1), token); w.Code != 404 {
		t.Fatalf("foreign=%d %s", w.Code, w.Body)
	}
	if w := send(path, token); w.Code != 200 || w.Body.String() != "data: result\n\n" {
		t.Fatalf("completion=%d %s", w.Code, w.Body)
	}
	if e = h.store.Delete(context.Background(), "alice", m.ID); e != nil {
		t.Fatal(e)
	}
	if w := send(path, token); w.Code != 404 {
		t.Fatalf("deleted=%d %s", w.Code, w.Body)
	}
	if calls != 1 {
		t.Fatalf("outbound count=%d", calls)
	}
}

func TestPersonalCredentialWriteRejectsPATOnIdentityBridge(t *testing.T) {
	h := personalFixture(t)
	created, e := h.store.Create(context.Background(), "alice", personalmodels.Model{
		BaseURL: "https://model.example/v1", Model: "chat", ContextWindow: 8192,
	}, "secret")
	if e != nil {
		t.Fatal(e)
	}
	attempt := func(token string) int {
		r := httptest.NewRequest("PUT", personalModelsPath+"/"+created.ID+"/key",
			strings.NewReader(`{"api_key":"replacement","base_url":"https://model.example/v1","model":"chat"}`))
		r.Header.Set("Authorization", "Bearer "+token)
		r.SetPathValue("model_id", created.ID)
		r.SetPathValue("field", "key")
		w := httptest.NewRecorder()
		h.public().ServeHTTP(w, r)
		return w.Code
	}
	// Personal access tokens may use a credential but must not replace it.
	if code := attempt("sk-blade-v3-personal-token"); code != 403 {
		t.Fatalf("PAT credential write=%d", code)
	}
	if code := attempt("sk-blade-v3-web-browser-token"); code != 200 {
		t.Fatalf("web credential write=%d", code)
	}
}
