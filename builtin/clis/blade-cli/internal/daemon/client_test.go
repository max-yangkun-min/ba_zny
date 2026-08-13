package daemon

import (
	"net/url"
	osuser "os/user"
	"path/filepath"
	"testing"
)

func TestFirstLine(t *testing.T) {
	if got := firstLine("codex-cli 1.2.3\nextra"); got != "codex-cli 1.2.3" {
		t.Fatalf("firstLine = %q", got)
	}
}

func TestBuildWSURLReportsHomeFromBladeHome(t *testing.T) {
	t.Setenv("HOME", "")
	home := filepath.Join(t.TempDir(), "home")

	rawURL, err := buildWSURL(
		"http://example.com:8020",
		"daemon-key",
		home,
		"blade-dev-01",
		filepath.Join(home, ".blade"),
		"machine-id",
		"dev",
	)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	if got := parsed.Query().Get("user_home"); got != home {
		t.Fatalf("user_home = %q, want %q", got, home)
	}
	if got := parsed.Query().Get("api_url"); got != "http://example.com:8020" {
		t.Fatalf("api_url = %q, want %q", got, "http://example.com:8020")
	}
}

func TestBuildWSURLReportsHTTPAPIURLForWebSocketBackend(t *testing.T) {
	rawURL, err := buildWSURL(
		"wss://ba.example.com",
		"daemon-key",
		"/workspace",
		"blade-dev-01",
		"/root/.blade",
		"machine-id",
		"dev",
	)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	if got := parsed.Query().Get("api_url"); got != "https://ba.example.com" {
		t.Fatalf("api_url = %q, want %q", got, "https://ba.example.com")
	}
}

func TestClientServerCreatesSessionsUnderUserHome(t *testing.T) {
	home := t.TempDir()
	server := newClientServer(filepath.Join(home, "workspace"), home)

	result, err := server.initSession(initSessionParams{SessionID: "session-1"})
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(home, agentWorkspaceDirName, "session-1")
	if got := result["workspace_path"]; got != want {
		t.Fatalf("workspace_path = %q, want %q", got, want)
	}
}

func TestResolveUserHomeWithoutHomeEnvironment(t *testing.T) {
	t.Setenv("HOME", "")
	current, err := osuser.Current()
	if err != nil {
		t.Skipf("current user lookup unavailable: %v", err)
	}

	home, err := resolveUserHome()
	if err != nil {
		t.Fatal(err)
	}
	want, err := filepath.Abs(current.HomeDir)
	if err != nil {
		t.Fatal(err)
	}
	if home != want {
		t.Fatalf("home = %q, want OS account home %q", home, want)
	}
}
