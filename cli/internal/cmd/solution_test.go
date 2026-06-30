package cmd

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSolutionValidateSendsPathAndRendersProblems(t *testing.T) {
	var method, path string
	var body solutionValidateRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		decodeJSON(t, r, &body)
		writeJSON(t, w, solutionValidateResp{
			OK:       false,
			Dir:      "solutions/demo",
			Problems: []string{"solution.yaml 缺少非空的 id 字段"},
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL, "solution", "validate", "solutions/demo")
	if err != nil {
		t.Fatalf("execute solution validate: %v", err)
	}
	if method != http.MethodPost {
		t.Fatalf("method = %s, want POST", method)
	}
	if path != "/api/sessions/session-1/solution:validate" {
		t.Fatalf("path = %s", path)
	}
	if body.Path != "solutions/demo" {
		t.Fatalf("body = %+v", body)
	}
	for _, want := range []string{"校验未通过", "缺少非空的 id 字段"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestSolutionPublishSendsFieldsAndRendersRegistryID(t *testing.T) {
	var method, path string
	var body solutionPublishRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		decodeJSON(t, r, &body)
		writeJSON(t, w, solutionPublishResp{
			Success:    true,
			RegistryID: "blade/demo",
			OpenURL:    "/open-solution?id=blade/demo",
		})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL,
		"solution", "publish", "--org", "blade", "--overwrite", "solutions/demo")
	if err != nil {
		t.Fatalf("execute solution publish: %v", err)
	}
	if method != http.MethodPost {
		t.Fatalf("method = %s, want POST", method)
	}
	if path != "/api/sessions/session-1/solution-publish" {
		t.Fatalf("path = %s", path)
	}
	if body.Org != "blade" || body.Path != "solutions/demo" || !body.Overwrite {
		t.Fatalf("body = %+v", body)
	}
	for _, want := range []string{"发布成功：blade/demo", "/open-solution?id=blade/demo"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q: %s", want, out)
		}
	}
}

func TestSolutionPublishRequiresOrg(t *testing.T) {
	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, "http://127.0.0.1:1", "solution", "publish")
	if err == nil {
		t.Fatal("expected error without --org")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestSolutionCommandsRequireSessionID(t *testing.T) {
	t.Setenv(envSessionID, "")
	_, err := runRootForTest(t, "http://127.0.0.1:1", "solution", "validate")
	if err == nil {
		t.Fatal("expected error without BLADE_SESSION_ID")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}
