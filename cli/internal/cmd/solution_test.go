package cmd

import (
	"archive/zip"
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func writeDemoSolution(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	sol := filepath.Join(dir, "demo")
	mustMkdir(t, filepath.Join(sol, "roles", "default"))
	mustWrite(t, filepath.Join(sol, "solution.yaml"), "id: demo\nname: 演示\n")
	mustWrite(t, filepath.Join(sol, "roles", "default", "role.yaml"), "id: default\n")
	mustWrite(t, filepath.Join(sol, ".env"), "SECRET=1")
	return sol
}

func mustMkdir(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", p, err)
	}
}

func mustWrite(t *testing.T, p, content string) {
	t.Helper()
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func TestSolutionPublishUploadsZipToRegistryPassthrough(t *testing.T) {
	sol := writeDemoSolution(t)

	var method, path, overwrite string
	var zipNames []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method = r.Method
		path = r.URL.Path
		overwrite = r.URL.Query().Get("overwrite")
		file, _, err := r.FormFile("file")
		if err != nil {
			t.Errorf("read form file: %v", err)
		} else {
			raw, _ := io.ReadAll(file)
			zr, zerr := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
			if zerr != nil {
				t.Errorf("open zip: %v", zerr)
			} else {
				for _, f := range zr.File {
					zipNames = append(zipNames, f.Name)
				}
			}
		}
		writeJSON(t, w, solutionUploadResp{ID: "blade/demo", Message: "created"})
	}))
	t.Cleanup(server.Close)

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(t, server.URL,
		"solution", "publish", "--org", "blade", "--overwrite", sol)
	if err != nil {
		t.Fatalf("execute solution publish: %v", err)
	}
	if method != http.MethodPost {
		t.Fatalf("method = %s, want POST", method)
	}
	if path != "/api/registry/solutions/blade/demo" {
		t.Fatalf("path = %s", path)
	}
	if overwrite != "true" {
		t.Fatalf("overwrite = %s, want true", overwrite)
	}
	joined := strings.Join(zipNames, ",")
	for _, want := range []string{"solution.yaml", "roles/default/role.yaml"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("zip missing %q: %s", want, joined)
		}
	}
	if strings.Contains(joined, ".env") {
		t.Fatalf("zip should exclude .env: %s", joined)
	}
	for _, want := range []string{"发布成功", "blade/demo", "/open-solution?id=blade/demo"} {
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

func TestSolutionPublishRejectsNonSolutionDir(t *testing.T) {
	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, "http://127.0.0.1:1", "solution", "publish", "--org", "blade", t.TempDir())
	if err == nil {
		t.Fatal("expected error for dir without solution.yaml")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

// ---- 预编译测试(preCompileCheck) ----

func writeSol(t *testing.T, dir, solYaml string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "solution.yaml"), []byte(solYaml), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestPreCompileSkipsNonCustom(t *testing.T) {
	dir := t.TempDir()
	writeSol(t, dir, "id: x\ntype: embedded\n")
	if err := preCompileCheck(dir); err != nil {
		t.Fatalf("embedded 应跳过: %v", err)
	}
}

func TestPreCompileSkipsCustomNoCompose(t *testing.T) {
	dir := t.TempDir()
	writeSol(t, dir, "id: x\ntype: custom\n")
	if err := preCompileCheck(dir); err != nil {
		t.Fatalf("无 compose 应跳过: %v", err)
	}
}

func TestBuildContextParsing(t *testing.T) {
	if buildContext("../src") != "../src" {
		t.Fatal("string 形式")
	}
	if buildContext(map[string]any{"context": "../src", "dockerfile": "Dockerfile"}) != "../src" {
		t.Fatal("map 形式")
	}
	if buildContext(nil) != "" {
		t.Fatal("nil 应为空")
	}
}

func TestTailLines(t *testing.T) {
	if got := tailLines("a\nb\nc\nd", 2); got != "c\nd" {
		t.Fatalf("got %q", got)
	}
}

func writeCustomNodeSolution(t *testing.T, buildScript string) string {
	t.Helper()
	dir := t.TempDir()
	writeSol(t, dir, "id: x\nname: X\nversion: \"0.1.0\"\nmanifest_version: 3\ntype: custom\n")
	mustMkdir(t, filepath.Join(dir, "deploy"))
	os.WriteFile(filepath.Join(dir, "deploy", "docker-compose.yaml"),
		[]byte("services:\n  app:\n    build:\n      context: ../app\n"), 0o644)
	mustMkdir(t, filepath.Join(dir, "app"))
	os.WriteFile(filepath.Join(dir, "app", "package.json"),
		[]byte(`{"name":"x","scripts":{"build":"`+buildScript+`"}}`), 0o644)
	return dir
}

func TestPreCompileFailsOnBadBuild(t *testing.T) {
	if _, err := exec.LookPath("npm"); err != nil {
		t.Skip("no npm")
	}
	dir := writeCustomNodeSolution(t, "node -e \\\"process.exit(1)\\\"")
	if err := preCompileCheck(dir); err == nil {
		t.Fatal("构建失败应中止发布")
	}
}

func TestPreCompilePassesOnGoodBuild(t *testing.T) {
	if _, err := exec.LookPath("npm"); err != nil {
		t.Skip("no npm")
	}
	dir := writeCustomNodeSolution(t, "node -e \\\"process.exit(0)\\\"")
	if err := preCompileCheck(dir); err != nil {
		t.Fatalf("构建成功应放行: %v", err)
	}
}
