package cmd

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestBgStopUsesStopEndpoint(t *testing.T) {
	var method string
	var path string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		writeJSON(t, w, bgStopResp{
			Message: "stopped",
			Task: bgTask{
				ID:          "BG01",
				Description: "运行服务",
				Status:      "done",
			},
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	if _, err := runRootForTest(t, server.URL, "bg", "stop", "BG01", "--json"); err != nil {
		t.Fatalf("execute bg stop: %v", err)
	}
	if method != http.MethodPost {
		t.Fatalf("method = %s, want POST", method)
	}
	if path != "/api/sessions/session-1/background-tasks/BG01/stop" {
		t.Fatalf("path = %s", path)
	}
}
