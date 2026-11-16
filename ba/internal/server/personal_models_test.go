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
func TestPersonalModelManagementDoesNotExposeSecretsOrCrossOwners(t *testing.T) {
	h := personalFixture(t)
	handler := h.public()
	body := `{"base_url":"https://model.example/v1/","model":"chat","api_key":"secret"}`
	invalid := call(t, handler, "POST", personalModelsPath, strings.Replace(body, `"chat"`, `[]`, 1), nil)
	if invalid.Code != 422 || strings.Contains(invalid.Body.String(), "secret") {
		t.Fatalf("invalid=%d %s", invalid.Code, invalid.Body)
	}
	created := call(t, handler, "POST", personalModelsPath, body, nil)
	var model personalmodels.Model
	_ = json.Unmarshal(created.Body.Bytes(), &model)
	if created.Code != 201 || model.ID == "" || strings.Contains(created.Body.String(), "secret") {
		t.Fatalf("created=%d %s", created.Code, created.Body)
	}
	if listed := call(t, handler, "GET", personalModelsPath, "", nil); listed.Code != 200 || strings.Contains(listed.Body.String(), "secret") {
		t.Fatalf("listed=%d %s", listed.Code, listed.Body)
	}
	h.auth = extraAuthClient(t, "bob")
	for _, method := range []string{"PUT", "DELETE"} {
		response := call(t, handler, method, personalModelsPath+"/"+model.ID, `{"api_key":"replacement"}`, map[string]string{"model_id": model.ID, "field": "key"})
		if response.Code != 404 {
			t.Fatalf("foreign %s=%d %s", method, response.Code, response.Body)
		}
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
		if e := json.NewDecoder(r.Body).Decode(&body); e != nil || body["model"] != "wire-model" {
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

func TestPersonalManagementRejectsPATOnIdentityBridge(t *testing.T) {
	h := personalFixture(t)
	r := httptest.NewRequest("GET", personalModelsPath, nil)
	r.Header.Set("Authorization", "Bearer sk-blade-v3-personal-token")
	w := httptest.NewRecorder()
	h.public().ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("PAT management=%d", w.Code)
	}
	r = httptest.NewRequest("GET", personalModelsPath, nil)
	r.Header.Set("Authorization", "Bearer sk-blade-v3-web-browser-token")
	w = httptest.NewRecorder()
	h.public().ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("web management=%d", w.Code)
	}
}
