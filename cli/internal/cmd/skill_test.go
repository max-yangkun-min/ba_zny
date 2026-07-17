package cmd

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestHubSkillSearchUsesHubEndpointAndShowsInstallState(t *testing.T) {
	var path string
	var body skillSearchRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		decodeJSON(t, r, &body)
		writeJSON(t, w, skillSearchResp{Results: []skillSummary{
			{SkillID: "org/installed", Description: "已安装能力", Installed: true},
			{SkillID: "org/new", Description: "新能力", Installed: false},
		}})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	out, err := runRootForTest(
		t, server.URL, "hub", "skill", "search", "数据", "--limit", "5",
	)
	if err != nil {
		t.Fatalf("execute hub skill search: %v", err)
	}
	if path != "/api/sessions/session-1/hub/skills:search" {
		t.Fatalf("path = %s", path)
	}
	if body.Query != "数据" || body.Limit != 5 {
		t.Fatalf("body = %+v", body)
	}
	for _, want := range []string{"org/installed [已安装]", "org/new [未安装]"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestHubSkillInstallUsesAccountInstallEndpoint(t *testing.T) {
	var path string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		writeJSON(t, w, skillInstallResp{
			Installed: true,
			SkillID:   "org/demo",
			Next:      "blade hub skill use org/demo",
		})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	out, err := runRootForTest(t, server.URL, "hub", "skill", "install", "org/demo")
	if err != nil {
		t.Fatalf("execute hub skill install: %v", err)
	}
	if path != "/api/sessions/session-1/hub/skills:install" {
		t.Fatalf("path = %s", path)
	}
	if !strings.Contains(out, "已安装到 Blade Hub：org/demo") {
		t.Fatalf("output = %s", out)
	}
}

func TestHubSkillUseRegistersMCP2CLIAlias(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions/session-1/hub/skills:use" {
			t.Errorf("path = %s", r.URL.Path)
		}
		writeJSON(t, w, skillUseResp{
			SkillID: "org/demo",
			Path:    "/workspace/.agents/skills/org/demo/SKILL.md",
			MCP: &skillMCPRuntime{
				Type:    "legacy_tools_py",
				Alias:   "org-demo-abcd1234",
				Command: "python3 adapter.py --skill org/demo",
				Env:     map[string]string{"MODE": "safe"},
				Invoke:  "mcp2cli @org-demo-abcd1234",
			},
		})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	original := runMCP2CLI
	t.Cleanup(func() { runMCP2CLI = original })
	var captured []string
	runMCP2CLI = func(args ...string) ([]byte, error) {
		captured = append([]string(nil), args...)
		return []byte("created"), nil
	}

	out, err := runRootForTest(t, server.URL, "hub", "skill", "use", "org/demo")
	if err != nil {
		t.Fatalf("execute hub skill use: %v", err)
	}
	wantArgs := []string{
		"bake", "create", "org-demo-abcd1234",
		"--mcp-stdio", "python3 adapter.py --skill org/demo",
		"--force", "--env", "MODE=safe",
	}
	if !reflect.DeepEqual(captured, wantArgs) {
		t.Fatalf("mcp2cli args = %#v, want %#v", captured, wantArgs)
	}
	for _, want := range []string{
		"已加载到当前会话：org/demo",
		"Skill 文档：/workspace/.agents/skills/org/demo/SKILL.md",
		"mcp2cli @org-demo-abcd1234 --list",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestHubSkillUpdateUsesHubEndpoint(t *testing.T) {
	var path string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		writeJSON(t, w, skillUpdateResp{
			Updated: true,
			SkillID: "org/demo",
			MCP: &skillMCPRuntime{
				Type:    "legacy_tools_py",
				Alias:   "org-demo-abcd1234",
				Command: "python3 adapter.py --skill org/demo",
				Env:     map[string]string{"MODE": "updated"},
				Invoke:  "mcp2cli @org-demo-abcd1234",
			},
		})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")
	original := runMCP2CLI
	t.Cleanup(func() { runMCP2CLI = original })
	var captured []string
	runMCP2CLI = func(args ...string) ([]byte, error) {
		captured = append([]string(nil), args...)
		return []byte("updated"), nil
	}

	out, err := runRootForTest(t, server.URL, "hub", "skill", "update", "org/demo")
	if err != nil {
		t.Fatalf("execute hub skill update: %v", err)
	}
	if path != "/api/sessions/session-1/hub/skills:update" {
		t.Fatalf("path = %s", path)
	}
	wantArgs := []string{
		"bake", "create", "org-demo-abcd1234",
		"--mcp-stdio", "python3 adapter.py --skill org/demo",
		"--force", "--env", "MODE=updated",
	}
	if !reflect.DeepEqual(captured, wantArgs) {
		t.Fatalf("mcp2cli args = %#v, want %#v", captured, wantArgs)
	}
	if !strings.Contains(out, "blade hub skill use org/demo") {
		t.Fatalf("output = %s", out)
	}
}

func TestHubSkillUpdateRendersAmbiguousCandidates(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, skillUpdateResp{Candidates: []skillSummary{
			{SkillID: "org-a/demo", DisplayName: "Demo A"},
			{SkillID: "org-b/demo", DisplayName: "Demo B"},
		}})
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	out, err := runRootForTest(t, server.URL, "hub", "skill", "update", "demo")
	if err != nil {
		t.Fatalf("execute ambiguous hub skill update: %v", err)
	}
	for _, want := range []string{"匹配到 2 个候选 Skill", "org-a/demo", "org-b/demo"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
	if strings.Contains(out, "已更新") {
		t.Fatalf("ambiguous update reported success: %s", out)
	}
}

func TestSkillPublishAndOrgsAreNestedUnderHub(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/sessions/session-1/skill-publish":
			writeJSON(t, w, skillPublishResp{Success: true, SkillID: "org/demo"})
		case "/api/registry/skills/orgs":
			writeJSON(t, w, skillOrgListResp{Orgs: []string{"org"}})
		default:
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv(envSessionID, "session-1")

	publish, err := runRootForTest(
		t, server.URL, "hub", "skill", "publish", "--org", "org",
	)
	if err != nil || !strings.Contains(publish, "发布成功：org/demo") {
		t.Fatalf("publish output=%q err=%v", publish, err)
	}
	orgs, err := runRootForTest(t, server.URL, "hub", "skill", "orgs")
	if err != nil || !strings.Contains(orgs, "blade hub skill publish --org <id>") {
		t.Fatalf("orgs output=%q err=%v", orgs, err)
	}
}

func TestLegacyBladeSkillCommandIsRemoved(t *testing.T) {
	_, err := runRootForTest(t, "http://127.0.0.1:1", "skill", "run", "demo", "tool")
	if err == nil || !strings.Contains(err.Error(), "unknown command") {
		t.Fatalf("expected removed skill command, got %v", err)
	}
}

func TestHubSkillCommandsRequireSessionID(t *testing.T) {
	t.Setenv(envSessionID, "")
	_, err := runRootForTest(
		t, "http://127.0.0.1:1", "hub", "skill", "use", "org/demo",
	)
	if err == nil {
		t.Fatal("expected error without BLADE_SESSION_ID")
	}
}

func decodeJSON(t *testing.T, r *http.Request, out any) {
	t.Helper()
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		t.Fatalf("read request body: %v", err)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		t.Fatalf("decode request body: %v", err)
	}
}
