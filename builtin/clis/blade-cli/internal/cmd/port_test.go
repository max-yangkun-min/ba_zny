package cmd

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPortAcquireTakesNoServiceName(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost ||
			r.URL.Path != "/api/sessions/session-1/ports/acquire" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		writeJSON(t, w, acquiredPort{Port: 21003})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	output, err := runRootForTest(t, server.URL, "port", "acquire")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output, "21003") {
		t.Fatalf("output = %s", output)
	}
}

func TestPortAcquireSeparatesUserAddressFromSandboxAddress(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, acquiredPort{
			Port:      21003,
			AccessURL: "http://21003-session-1.app.example.com",
			LocalURL:  "http://127.0.0.1:21003",
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	output, err := runRootForTest(t, server.URL, "port", "acquire")
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{
		"用户访问地址：http://21003-session-1.app.example.com",
		"不要自己拼 host:port",
		"沙盒内自测地址：http://127.0.0.1:21003",
		"不要发给用户",
	} {
		if !strings.Contains(output, expected) {
			t.Fatalf("output missing %q: %s", expected, output)
		}
	}
}

func TestPortAcquireShowsPortsTheAppAlreadyHolds(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, acquiredPort{
			Port: 21004,
			HeldPorts: []heldPort{
				{Port: 21003, Command: "node vite dev"},
			},
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	output, err := runRootForTest(t, server.URL, "port", "acquire")
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []string{"21003（node vite dev）", "直接用它的端口"} {
		if !strings.Contains(output, expected) {
			t.Fatalf("output missing %q: %s", expected, output)
		}
	}
}

func TestPortReleaseTakesAPortNumber(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete ||
			r.URL.Path != "/api/sessions/session-1/ports/21003" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		writeJSON(t, w, releasedPort{Port: 21003})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	output, err := runRootForTest(t, server.URL, "port", "release", "21003")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output, "已归还端口 21003") {
		t.Fatalf("output = %s", output)
	}
}

func TestPortReleaseRejectsANonPortArgument(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Fatal("release must not reach the server with an invalid port")
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	if _, err := runRootForTest(t, server.URL, "port", "release", "frontend"); err == nil {
		t.Fatal("expected an input error")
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
					Command:   "node vite dev",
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
		"21000（运行中：node vite dev）",
		"可申请：21001",
		"已占用：21002",
	} {
		if !strings.Contains(output, expected) {
			t.Fatalf("output missing %q: %s", expected, output)
		}
	}
}

func TestPortGatewayHintsAppearOnlyForGatewayResponses(t *testing.T) {
	acquired := acquiredPort{Port: 21003, AccessURL: "https://21003-s-test.example.com", ViaGateway: true}
	if output := renderAcquiredPort(acquired); !strings.Contains(output, "WebSocket Origin") || !strings.Contains(output, "同源入口") {
		t.Fatalf("acquire output = %s", output)
	}
	list := portInventory{Ports: []portStatus{{Port: 21003, State: "assigned", AccessURL: acquired.AccessURL, ViaGateway: true}}}
	if output := renderPortInventory(list); !strings.Contains(output, acquired.AccessURL) || !strings.Contains(output, "WebSocket Origin") {
		t.Fatalf("list output = %s", output)
	}
	acquired.ViaGateway = false
	list.Ports[0].ViaGateway = false
	if output := renderAcquiredPort(acquired); strings.Contains(output, "WebSocket Origin") {
		t.Fatalf("non-gateway acquire output = %s", output)
	}
	if output := renderPortInventory(list); strings.Contains(output, "WebSocket Origin") {
		t.Fatalf("non-gateway list output = %s", output)
	}
}
