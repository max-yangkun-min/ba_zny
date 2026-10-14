package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Stale rows are deliberately preserved but never consulted by the public
// gateway or retained-capability selection.
func TestRetainedCapabilityIgnoresRetiredSessionOwner(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()
	if _, err := d.business.store.DB.Exec(`CREATE TABLE session_service_routes(session_id TEXT PRIMARY KEY,service_url TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := d.business.store.DB.Exec(`INSERT INTO session_service_routes VALUES('s1','http://127.0.0.1:18028')`); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BLADE_AGENT_SERVICE_URL", "http://127.0.0.1:18020")
	retained, err := c.retained(ctx, "s1")
	if err != nil || retained {
		t.Fatalf("ordinary session still has an owner: %v %v", retained, err)
	}
	result := httptest.NewRecorder()
	routerWithSessionAdmission([]route{{path: "/api/sessions/{session_id}", methods: []string{"GET"}, handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })}}, nil, false).ServeHTTP(result, httptest.NewRequest(http.MethodGet, "/api/sessions/s1", nil))
	if result.Code != 204 {
		t.Fatalf("retired owner blocked Go: %d", result.Code)
	}
	if _, err := d.business.store.DB.Exec(`UPDATE session_runtime SET runtime_type='native'`); err != nil {
		t.Fatal(err)
	}
	if retained, err = c.retained(ctx, "s1"); err != nil || !retained {
		t.Fatalf("native lost its connection capability: %v %v", retained, err)
	}
	if _, err := d.business.store.DB.Exec(`UPDATE session_runtime SET runtime_type='sandbox'; UPDATE sessions SET replay_state='{"status":"replay"}'`); err != nil {
		t.Fatal(err)
	}
	if retained, err = c.retained(ctx, "s1"); err != nil || !retained {
		t.Fatalf("replay lost its cancellation capability: %v %v", retained, err)
	}
}
