package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func TestRunnerPrepareResetsReadinessWithoutDDL(t *testing.T) {
	c, writes := finalizationFixture(t)
	if _, err := c.DB.Exec("DROP TABLE session_run_waiters"); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	RegisterRunnerMaintenanceHandlers(mux, c, writes, &consumer.Finalizer{Consumer: c})
	request := func(operation string) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/internal/runner/maintenance/"+operation, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", operation, response.Code, response.Body)
		}
		return response
	}
	assertReady := func(want bool) {
		t.Helper()
		var status struct{ Ready bool }
		if err := json.Unmarshal(request("status").Body.Bytes(), &status); err != nil || status.Ready != want {
			t.Fatalf("ready = %v, want %v (decode error: %v)", status.Ready, want, err)
		}
	}

	assertReady(false)
	request("activate")
	assertReady(true)
	request("prepare")
	request("tick")
	assertReady(false)
	var count int
	if err := c.DB.QueryRow("SELECT count(*) FROM sqlite_master WHERE name = 'session_run_waiters'").Scan(&count); err != nil || count != 0 {
		t.Fatalf("prepare recreated waiter table: count=%d err=%v", count, err)
	}
	request("activate")
	assertReady(true)
}
