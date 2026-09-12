package config

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestLoadDotenvMatrix(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), []byte("[project]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(original) })

	for _, tc := range []struct {
		name string
		env  string
		want map[string]string
	}{
		{name: "basic", env: "A=1\nB = 1 \nC=\n", want: map[string]string{"A": "1", "B": "1", "C": ""}},
		{name: "comments", env: "# A=1\nA=1 # c\nB=1\t# c\nC=1#c\n", want: map[string]string{"A": "1", "B": "1", "C": "1#c"}},
		{name: "quotes", env: "A='a # b'\nB=\"x=y\"\n", want: map[string]string{"A": "a # b", "B": "x=y"}},
		{name: "escapes", env: "A=\"a\\\"b\"\nB=\"a\\\\b\"\nC=\"a\\nb\"\n", want: map[string]string{"A": "a\"b", "B": `a\b`, "C": "a\nb"}},
		{name: "multiline", env: "A=\"first\nsecond\n\"\nB=2\n", want: map[string]string{"A": "first\nsecond\n", "B": "2"}},
		{name: "assignment-like multiline", env: "A=\"l1\nB=2\nl3\"\n", want: map[string]string{"A": "l1\nB=2\nl3"}},
		{name: "duplicate", env: "A=1\nA=2\n", want: map[string]string{"A": "2"}},
		{name: "interpolation", env: "B=v\nA=${B}/x\n", want: map[string]string{"A": "v/x", "B": "v"}},
		{name: "chinese", env: "A=你是 Blade Agent，擅长把复杂任务转成结论\n", want: map[string]string{"A": "你是 Blade Agent，擅长把复杂任务转成结论"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for key := range tc.want {
				os.Unsetenv(key)
				t.Cleanup(func() { os.Unsetenv(key) })
			}
			if err := os.WriteFile(filepath.Join(root, ".env"), []byte(strings.ReplaceAll(tc.env, "\n", "\r\n")), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := Load(); err != nil {
				t.Fatal(err)
			}
			for key, want := range tc.want {
				if got := os.Getenv(key); got != want {
					t.Errorf("%s=%q, want %q", key, got, want)
				}
			}
		})
	}
}

func TestLoadProcessEnvironmentPrecedenceAndPaths(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), []byte("[project]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("WORKSPACE_PATH=file\nBLADE_AGENT_DATABASE_URL=postgresql://file\nBLADE_SKILL_PATHS=relative:/absolute\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(original) })
	t.Setenv("WORKSPACE_PATH", "process")
	t.Setenv("BLADE_AGENT_DATABASE_URL", " postgresql://process ")
	t.Setenv("BLADE_SKILL_PATHS", "")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(cfg.RepoRoot, "process"); cfg.Workspace != want {
		t.Fatalf("workspace=%q, want %q", cfg.Workspace, want)
	}
	if cfg.DatabaseURL != "postgresql://process" {
		t.Fatalf("database URL=%q", cfg.DatabaseURL)
	}
	if !reflect.DeepEqual(cfg.SkillPaths, []string(nil)) {
		t.Fatalf("skill paths=%v", cfg.SkillPaths)
	}
}

func TestLoadDefaultsWithoutDotenv(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), []byte("[project]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(original) })
	os.Unsetenv("WORKSPACE_PATH")
	os.Unsetenv("BLADE_AGENT_DATABASE_URL")
	os.Unsetenv("BLADE_SKILL_PATHS")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Workspace != filepath.Join(cfg.RepoRoot, "workspace") || cfg.DatabaseURL != "" || cfg.SkillPaths != nil {
		t.Fatalf("defaults=%+v", cfg)
	}
}

func TestLoadProjectsWorkspaceDatabaseAndSkillPaths(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), []byte("[project]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("WORKSPACE_PATH=relative\nBLADE_AGENT_DATABASE_URL= postgresql://u:p@127.0.0.1:5432/db \nBLADE_SKILL_PATHS=skills:/absolute/skill\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(original) })
	os.Unsetenv("WORKSPACE_PATH")
	os.Unsetenv("BLADE_AGENT_DATABASE_URL")
	os.Unsetenv("BLADE_SKILL_PATHS")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Workspace != filepath.Join(cfg.RepoRoot, "relative") {
		t.Fatalf("workspace=%q", cfg.Workspace)
	}
	if cfg.DatabaseURL != "postgresql://u:p@127.0.0.1:5432/db" {
		t.Fatalf("database URL=%q", cfg.DatabaseURL)
	}
	wantSkills := []string{filepath.Join(cfg.RepoRoot, "skills"), "/absolute/skill"}
	if !reflect.DeepEqual(cfg.SkillPaths, wantSkills) {
		t.Fatalf("skill paths=%v, want %v", cfg.SkillPaths, wantSkills)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("WORKSPACE_PATH", "~/ws")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Workspace != filepath.Join(home, "ws") {
		t.Fatalf("tilde workspace=%q", cfg.Workspace)
	}
	t.Setenv("BLADE_SKILL_PATHS", "~/skills")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(home, "skills"); !reflect.DeepEqual(cfg.SkillPaths, []string{want}) {
		t.Fatalf("tilde skill paths=%v, want %v", cfg.SkillPaths, []string{want})
	}
}

// The gateway serves the app shell for client routes, so it must resolve the
// same directory nginx reads. The variable is shared with Python on purpose:
// one deployment has one build, not one path per process.
func TestLoadResolvesFrontendDist(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "server"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyproject.toml"), []byte("[project]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(original) })
	os.Unsetenv("WORKSPACE_PATH")
	os.Unsetenv("FRONTEND_DIST_DIR")

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(cfg.RepoRoot, "web", "apps", "web", "dist"); cfg.FrontendDist != want {
		t.Fatalf("default frontend dist=%q, want %q", cfg.FrontendDist, want)
	}

	// A relative override resolves against the repository root, matching how the
	// workspace and skill paths are handled.
	t.Setenv("FRONTEND_DIST_DIR", "custom/dist")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(cfg.RepoRoot, "custom", "dist"); cfg.FrontendDist != want {
		t.Fatalf("relative frontend dist=%q, want %q", cfg.FrontendDist, want)
	}

	// An absolute override is taken as written, so the image value survives.
	t.Setenv("FRONTEND_DIST_DIR", "/app/web/apps/web/dist")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.FrontendDist != "/app/web/apps/web/dist" {
		t.Fatalf("absolute frontend dist=%q", cfg.FrontendDist)
	}

	// Blank means unset; a stray empty variable must not resolve to the repo root.
	t.Setenv("FRONTEND_DIST_DIR", "   ")
	cfg, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(cfg.RepoRoot, "web", "apps", "web", "dist"); cfg.FrontendDist != want {
		t.Fatalf("blank frontend dist=%q, want %q", cfg.FrontendDist, want)
	}
}
