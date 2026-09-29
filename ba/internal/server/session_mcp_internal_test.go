package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMCPBridgeAcceptsOnlyLoopbackPeers(t *testing.T) {
	handler := loopbackMCPHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	for _, test := range []struct {
		remote string
		want   int
	}{
		{"127.0.0.1:1234", http.StatusNoContent},
		{"[::1]:1234", http.StatusNoContent},
		{"192.0.2.5:1234", http.StatusNotFound},
		{"bad-address", http.StatusNotFound},
	} {
		request := httptest.NewRequest(http.MethodPost, "/api/internal/session-mcp/discover", nil)
		request.RemoteAddr = test.remote
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != test.want {
			t.Errorf("remote %s: got %d, want %d", test.remote, recorder.Code, test.want)
		}
	}
}
