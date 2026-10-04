package config

import (
	"fmt"
	"os"
	osuser "os/user"
	"path/filepath"
	"strings"

	"github.com/joho/godotenv"
)

type Config struct {
	RepoRoot     string
	Workspace    string
	DatabaseURL  string
	FrontendDist string
}

// Load reads the developer .env without overriding explicitly supplied process
// variables. Production containers receive configuration through compose env.
// It owns WORKSPACE_PATH resolution for both the gateway and a runner without
// --workspace: unset or empty means repoRoot/workspace; relative paths use the
// repository root, not the current directory. An explicit empty process value
// still takes precedence over .env. Python startup keeps the matching resolver
// in server/app.py; see the R20 configuration ownership note.
func Load() (Config, error) {
	root := findRepoRoot()
	if env := filepath.Join(root, ".env"); fileExists(env) {
		if err := godotenv.Load(env); err != nil {
			return Config{}, fmt.Errorf("load .env: %w", err)
		}
	}
	workspace := os.Getenv("WORKSPACE_PATH")
	if workspace == "" {
		workspace = "workspace"
	}
	workspace = expandUser(workspace)
	if !filepath.IsAbs(workspace) {
		workspace = filepath.Join(root, workspace)
	}
	workspace, err := filepath.Abs(workspace)
	if err != nil {
		return Config{}, fmt.Errorf("resolve workspace: %w", err)
	}
	for _, part := range strings.Split(os.Getenv("BLADE_SKILL_PATHS"), string(os.PathListSeparator)) {
		if strings.TrimSpace(part) != "" {
			return Config{}, fmt.Errorf("BLADE_SKILL_PATHS 已废弃；请从部署配置或 .env 中删除该变量，将技能发布到 Hub 后安装使用；现有会话技能快照会保留")
		}
	}
	return Config{
		RepoRoot:     root,
		Workspace:    filepath.Clean(workspace),
		DatabaseURL:  strings.TrimSpace(os.Getenv("BLADE_AGENT_DATABASE_URL")),
		FrontendDist: resolveFrontendDist(root),
	}, nil
}

// resolveFrontendDist locates the built SPA assets that the Go gateway serves
// for unresolved deep links. It reuses FRONTEND_DIST_DIR so a deployment keeps
// one path definition for both processes, and falls back to the repository
// layout when the variable is unset (local development and the image, whose
// working directory is the repository root).
func resolveFrontendDist(root string) string {
	configured := strings.TrimSpace(os.Getenv("FRONTEND_DIST_DIR"))
	if configured == "" {
		return filepath.Join(root, "web", "apps", "web", "dist")
	}
	configured = expandUser(configured)
	if !filepath.IsAbs(configured) {
		configured = filepath.Join(root, configured)
	}
	return filepath.Clean(configured)
}

func expandUser(path string) string {
	if !strings.HasPrefix(path, "~") {
		return path
	}
	sep := strings.IndexByte(path, '/')
	name, rest := path[1:], ""
	if sep >= 0 {
		name, rest = path[1:sep], path[sep+1:]
	}
	var home string
	if name == "" {
		home, _ = os.UserHomeDir()
	} else if u, err := osuser.Lookup(name); err == nil {
		home = u.HomeDir
	}
	if home == "" {
		return path
	}
	if rest == "" {
		return home
	}
	return filepath.Join(home, rest)
}

func findRepoRoot() string {
	starts := []string{}
	if exe, err := os.Executable(); err == nil {
		starts = append(starts, filepath.Dir(exe))
	}
	if cwd, err := os.Getwd(); err == nil {
		starts = append(starts, cwd)
	}
	for _, start := range starts {
		p, _ := filepath.Abs(start)
		for {
			if fileExists(filepath.Join(p, "pyproject.toml")) && fileExists(filepath.Join(p, "server")) {
				return p
			}
			next := filepath.Dir(p)
			if next == p {
				break
			}
			p = next
		}
	}
	if cwd, err := os.Getwd(); err == nil {
		return cwd
	}
	return "."
}

func fileExists(path string) bool { _, err := os.Stat(path); return err == nil }
