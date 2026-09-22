package cmd

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/so2liu/blade-agent/cli/internal/client"
)

func TestExitCodeForChatTimeoutAndInterrupt(t *testing.T) {
	if got := ExitCodeFor(client.NewTimeoutError("timeout")); got != 124 {
		t.Fatalf("timeout exit code = %d", got)
	}
	if got := ExitCodeFor(client.NewInterruptedError("interrupt")); got != 130 {
		t.Fatalf("interrupt exit code = %d", got)
	}
}

func TestMCPUsesRootAPIOverrides(t *testing.T) {
	originalURL, originalToken := flagAPIURL, flagAPITok
	t.Cleanup(func() { flagAPIURL, flagAPITok = originalURL, originalToken })
	flagAPIURL, flagAPITok = "http://override", "override-token"
	t.Setenv("BLADE_API_URL", "http://stale")
	t.Setenv("BLADE_API_TOKEN", "stale-token")
	base, token := mcpAPIConfigValues()
	if base != "http://override" || token != "override-token" {
		t.Fatalf("MCP API config = %q|%q", base, token)
	}
}

func TestRootHelpMarksDaemonAsPlatformInternal(t *testing.T) {
	var output bytes.Buffer
	root := NewRoot()
	root.SetOut(&output)
	root.SetErr(&output)
	root.SetArgs([]string{"--help"})

	if err := root.Execute(); err != nil {
		t.Fatalf("root help: %v", err)
	}
	help := output.String()
	if !strings.Contains(help, "blade daemon 是由平台自动启动和维护的内部运行时") {
		t.Fatalf("root help missing daemon boundary: %q", help)
	}
	if !strings.Contains(help, "不能用于启动 Blade Agent 后端") {
		t.Fatalf("root help missing backend boundary: %q", help)
	}
	// 命令列的对齐宽度随最长命令名变化（新增子命令会改变空格数），
	// 这里只校验 daemon 命令带上了「平台内部」的描述，不锁死对齐空格。
	if !regexp.MustCompile(`daemon\s+平台内部运行时（不供智能体调用）`).MatchString(help) {
		t.Fatalf("daemon command is still ambiguous: %q", help)
	}
}

func TestMCPRequestDeclaresClient(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Blade-Client") != "blade-cli" || r.Header.Get("Authorization") != "Bearer test-token" {
			t.Errorf("MCP request lost client attribution or authentication")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer server.Close()
	originalURL, originalToken := flagAPIURL, flagAPITok
	t.Cleanup(func() { flagAPIURL, flagAPITok = originalURL, originalToken })
	flagAPIURL, flagAPITok = server.URL, "test-token"
	if _, err := bladeRequest(context.Background(), "/api/skills/invoke", map[string]string{}); err != nil {
		t.Fatal(err)
	}
}
