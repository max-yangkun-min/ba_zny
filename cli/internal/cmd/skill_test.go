package cmd

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSkillSearchUsesSessionScopedEndpoint(t *testing.T) {
	var method, path string
	var body skillSearchRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		decodeJSON(t, r, &body)
		writeJSON(t, w, skillSearchResp{
			Results: []skillSummary{
				{SkillID: "data-analysis", DisplayName: "数据分析", Description: "分析数据"},
			},
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "skill", "search", "数据", "--limit", "5")
	if err != nil {
		t.Fatalf("execute skill search: %v", err)
	}
	if method != http.MethodPost {
		t.Fatalf("method = %s, want POST", method)
	}
	if path != "/api/sessions/session-1/skills:search" {
		t.Fatalf("path = %s", path)
	}
	if body.Query != "数据" || body.Limit != 5 {
		t.Fatalf("body = %+v", body)
	}
	if !strings.Contains(out, "data-analysis") {
		t.Fatalf("output missing skill id: %s", out)
	}
}

func TestSkillUseRendersToolsAndContent(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions/session-1/skills:use" {
			t.Errorf("path = %s", r.URL.Path)
		}
		writeJSON(t, w, skillUseResp{
			SkillID:     "data-analysis",
			Description: "分析数据",
			Content:     "# 数据分析\n步骤……",
			Tools: []skillToolSummary{
				{Name: "analyze", Description: "分析 CSV", Signature: "(file: str, top_n: int = 10)"},
			},
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "skill", "use", "data-analysis")
	if err != nil {
		t.Fatalf("execute skill use: %v", err)
	}
	for _, want := range []string{"data-analysis", "analyze(file: str, top_n: int = 10)", "# 数据分析"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestSkillUpdateUsesSessionScopedEndpoint(t *testing.T) {
	var method, path string
	var body skillUseRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		decodeJSON(t, r, &body)
		writeJSON(t, w, skillUpdateResp{
			Updated: true, SkillID: "org/data-analysis", Description: "最新版",
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "skill", "update", "org/data-analysis")
	if err != nil {
		t.Fatalf("execute skill update: %v", err)
	}
	if method != http.MethodPost || path != "/api/sessions/session-1/skills:update" {
		t.Fatalf("request = %s %s", method, path)
	}
	if body.Skill != "org/data-analysis" {
		t.Fatalf("body = %+v", body)
	}
	for _, want := range []string{"已更新：org/data-analysis", "blade skill use org/data-analysis"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestSkillUseRendersSchemaObjectSignature(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, skillUseResp{
			SkillID: "data-analysis",
			Content: "# 数据分析\n步骤……",
			Tools: []skillToolSummary{
				{
					Name: "analyze",
					Signature: map[string]any{
						"type": "object",
						"properties": map[string]any{
							"file": map[string]any{"type": "string"},
						},
						"required": []any{"file"},
					},
				},
			},
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "skill", "use", "data-analysis")
	if err != nil {
		t.Fatalf("execute skill use: %v", err)
	}
	if !strings.Contains(out, "参数 schema") || !strings.Contains(out, `"file"`) {
		t.Fatalf("output missing schema object: %s", out)
	}
}

func TestSkillUseRendersCandidates(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, skillUseResp{
			Candidates: []skillSummary{
				{SkillID: "a/skill-one", Description: "其一"},
				{SkillID: "b/skill-two", Description: "其二"},
			},
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "skill", "use", "skill")
	if err != nil {
		t.Fatalf("execute skill use: %v", err)
	}
	if !strings.Contains(out, "a/skill-one") || !strings.Contains(out, "b/skill-two") {
		t.Fatalf("output missing candidates: %s", out)
	}
}

func TestSkillRunSendsArgsAndRendersResult(t *testing.T) {
	var body skillRunRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions/session-1/skills:run-tool" {
			t.Errorf("path = %s", r.URL.Path)
		}
		decodeJSON(t, r, &body)
		writeJSON(t, w, skillRunResp{
			SkillID:  "data-analysis",
			ToolName: "analyze",
			Result:   json.RawMessage(`{"rows": 42}`),
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL,
		"skill", "run", "data-analysis", "analyze", "--args", `{"file": "a.csv"}`)
	if err != nil {
		t.Fatalf("execute skill run: %v", err)
	}
	if body.Skill != "data-analysis" || body.Tool != "analyze" {
		t.Fatalf("body = %+v", body)
	}
	if body.Args["file"] != "a.csv" {
		t.Fatalf("args = %+v", body.Args)
	}
	if !strings.Contains(out, `"rows": 42`) {
		t.Fatalf("output = %s", out)
	}
}

func TestSkillRunRendersResultFile(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, skillRunResp{
			SkillID:    "data-analysis",
			ToolName:   "analyze",
			ResultFile: ".blade/skill_results/analyze-001.json",
			Preview:    "{\"rows\": 42, ...",
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL,
		"skill", "run", "data-analysis", "analyze")
	if err != nil {
		t.Fatalf("execute skill run: %v", err)
	}
	if !strings.Contains(out, ".blade/skill_results/analyze-001.json") {
		t.Fatalf("output missing result file: %s", out)
	}
}

func TestSkillRunRendersCandidates(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, skillRunResp{
			Candidates: []skillSummary{
				{SkillID: "a/skill-one", Description: "其一"},
				{SkillID: "b/skill-two", Description: "其二"},
			},
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "skill", "run", "skill", "analyze")
	if err != nil {
		t.Fatalf("execute skill run: %v", err)
	}
	if !strings.Contains(out, "a/skill-one") || !strings.Contains(out, "b/skill-two") {
		t.Fatalf("output missing candidates: %s", out)
	}
	if strings.Contains(out, "无输出") {
		t.Fatalf("candidate response rendered as empty output: %s", out)
	}
}

func TestSkillRunRejectsInvalidArgsJSON(t *testing.T) {
	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, "http://127.0.0.1:1",
		"skill", "run", "data-analysis", "analyze", "--args", "{not-json")
	if err == nil {
		t.Fatal("expected error for invalid --args")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestSkillRunRejectsNullArgsJSON(t *testing.T) {
	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, "http://127.0.0.1:1",
		"skill", "run", "data-analysis", "analyze", "--args", "null")
	if err == nil {
		t.Fatal("expected error for null --args")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestSkillPublishSendsOrgAndRendersSkillID(t *testing.T) {
	var method, path string
	var body skillPublishRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		decodeJSON(t, r, &body)
		writeJSON(t, w, skillPublishResp{
			Success: true,
			SkillID: "blade/demo-skill",
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "skill", "publish", "--org", "blade")
	if err != nil {
		t.Fatalf("execute skill publish: %v", err)
	}
	if method != http.MethodPost {
		t.Fatalf("method = %s, want POST", method)
	}
	if path != "/api/sessions/session-1/skill-publish" {
		t.Fatalf("path = %s", path)
	}
	if body.Org != "blade" {
		t.Fatalf("body = %+v", body)
	}
	if !strings.Contains(out, "发布成功：blade/demo-skill") {
		t.Fatalf("output = %s", out)
	}
}

func TestSkillOrgsRendersPublishableOrgIDs(t *testing.T) {
	var method, path string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		writeJSON(t, w, skillOrgListResp{
			Orgs: []string{"blade"},
			OrgOptions: []skillOrgOption{
				{ID: "blade", DisplayName: "Blade", Kind: "org"},
				{ID: "user-1", DisplayName: "我的空间", Kind: "personal", IsMine: true},
			},
		})
	}))
	t.Cleanup(server.Close)

	out, err := runRootForTest(t, server.URL, "skill", "orgs")
	if err != nil {
		t.Fatalf("execute skill orgs: %v", err)
	}
	if method != http.MethodGet {
		t.Fatalf("method = %s, want GET", method)
	}
	if path != "/api/registry/skills/orgs" {
		t.Fatalf("path = %s", path)
	}
	for _, want := range []string{"id: blade", "Blade", "id: user-1", "blade skill publish --org <id>"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestSkillPublishRequiresOrg(t *testing.T) {
	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, "http://127.0.0.1:1", "skill", "publish")
	if err == nil {
		t.Fatal("expected error without --org")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestSkillCommandsRequireSessionID(t *testing.T) {
	t.Setenv(envSessionID, "")
	_, err := runRootForTest(t, "http://127.0.0.1:1", "skill", "use", "data-analysis")
	if err == nil {
		t.Fatal("expected error without BLADE_SESSION_ID")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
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
