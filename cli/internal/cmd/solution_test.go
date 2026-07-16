package cmd

import (
	"archive/zip"
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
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
		"hub", "solution", "publish", "--org", "blade", "--overwrite", sol)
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
	_, err := runRootForTest(t, "http://127.0.0.1:1", "hub", "solution", "publish")
	if err == nil {
		t.Fatal("expected error without --org")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestSolutionPublishRejectsNonSolutionDir(t *testing.T) {
	t.Setenv(envSessionID, "session-1")
	_, err := runRootForTest(t, "http://127.0.0.1:1", "hub", "solution", "publish", "--org", "blade", t.TempDir())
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

func TestBuildSpecParsing(t *testing.T) {
	if ctx, df := buildSpec("../src"); ctx != "../src" || df != "Dockerfile" {
		t.Fatalf("string 形式: %q %q", ctx, df)
	}
	if ctx, df := buildSpec(map[string]any{"context": "../src", "dockerfile": "Dockerfile.prod"}); ctx != "../src" || df != "Dockerfile.prod" {
		t.Fatalf("map 形式: %q %q", ctx, df)
	}
	if ctx, df := buildSpec(map[string]any{"context": "../src"}); ctx != "../src" || df != "Dockerfile" {
		t.Fatalf("map 缺 dockerfile 应缺省 Dockerfile: %q %q", ctx, df)
	}
	if ctx, _ := buildSpec(nil); ctx != "" {
		t.Fatal("nil 应为空 context")
	}
}

func TestTailLines(t *testing.T) {
	if got := tailLines("a\nb\nc\nd", 2); got != "c\nd" {
		t.Fatalf("got %q", got)
	}
}

// writeCustomDockerSolution 造一个 custom 方案：deploy/docker-compose.yaml 里 app service
// 用 build.context=../app，app/ 下放给定内容的 Dockerfile。预编译会对它跑 docker build。
func writeCustomDockerSolution(t *testing.T, dockerfile string) string {
	t.Helper()
	dir := t.TempDir()
	writeSol(t, dir, "id: x\nname: X\nversion: \"0.1.0\"\nmanifest_version: 3\ntype: custom\n")
	mustMkdir(t, filepath.Join(dir, "deploy"))
	os.WriteFile(filepath.Join(dir, "deploy", "docker-compose.yaml"),
		[]byte("services:\n  app:\n    build:\n      context: ../app\n"), 0o644)
	mustMkdir(t, filepath.Join(dir, "app"))
	os.WriteFile(filepath.Join(dir, "app", "Dockerfile"), []byte(dockerfile), 0o644)
	return dir
}

func TestPreCompileFailsOnBadBuild(t *testing.T) {
	if !dockerAvailable() {
		t.Skip("no docker")
	}
	// scratch 无 shell，RUN 会立即失败——无需联网即可触发 docker build 失败。
	dir := writeCustomDockerSolution(t, "FROM scratch\nRUN true\n")
	if err := preCompileCheck(dir); err == nil {
		t.Fatal("docker build 失败应中止发布")
	}
}

func TestPreCompilePassesOnGoodBuild(t *testing.T) {
	if !dockerAvailable() {
		t.Skip("no docker")
	}
	// scratch + COPY 本地文件，无需联网即可构建成功。
	dir := writeCustomDockerSolution(t, "FROM scratch\nCOPY Dockerfile /\n")
	if err := preCompileCheck(dir); err != nil {
		t.Fatalf("docker build 成功应放行: %v", err)
	}
}
