package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPortAcquireUsesCurrentSession(t *testing.T) {
	var body map[string]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost ||
			r.URL.Path != "/api/sessions/session-1/ports/acquire" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, acquiredPort{
			Service: "frontend",
			Port:    21003,
			EnvVar:  "BLADE_FRONTEND_PORT",
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	output, err := runRootForTest(t, server.URL, "port", "acquire", "frontend")
	if err != nil {
		t.Fatal(err)
	}
	if body["service"] != "frontend" {
		t.Fatalf("body = %#v", body)
	}
	if !strings.Contains(output, "BLADE_FRONTEND_PORT=21003") {
		t.Fatalf("output = %s", output)
	}
}

func TestPortListRendersAllStates(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, portInventory{
			Ports: []portStatus{
				{
					Port:      21000,
					State:     "assigned",
					Listening: true,
					Service:   "frontend",
					EnvVar:    "BLADE_FRONTEND_PORT",
				},
				{Port: 21001, State: "available"},
				{Port: 21002, State: "occupied", Listening: true},
			},
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	output, err := runRootForTest(t, server.URL, "port", "list")
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{
		"frontend: 21000",
		"可申请：21001",
		"已占用：21002",
	} {
		if !strings.Contains(output, expected) {
			t.Fatalf("output missing %q: %s", expected, output)
		}
	}
}
