package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func removalRootFixture(t *testing.T, layout string, project bool) (*Server, string, string) {
	t.Helper()
	if layout != "canonical" && runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege")
	}
	base := t.TempDir()
	parent := filepath.Join(base, "real")
	workspace := filepath.Join(parent, "workspace")
	home := filepath.Join(base, "home")
	for _, dir := range []string{filepath.Join(workspace, "project"), home} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	alias := ""
	if layout == "ancestor alias" {
		alias = filepath.Join(base, "alias")
		if err := os.Symlink(parent, alias); err != nil {
			t.Fatal(err)
		}
		workspace = filepath.Join(alias, "workspace")
	} else if layout == "root alias" && !project {
		alias = filepath.Join(base, "workspace-alias")
		if err := os.Symlink(workspace, alias); err != nil {
			t.Fatal(err)
		}
		workspace = alias
	}
	root := workspace
	if project {
		root = filepath.Join(workspace, "project")
		if layout == "root alias" {
			alias = filepath.Join(workspace, "project-alias")
			if err := os.Symlink(root, alias); err != nil {
				t.Fatal(err)
			}
			root = alias
		}
	}
	return &Server{workspace: workspace, home: home}, root, alias
}

func TestRemovePathProtectsCanonicalAndAliasedRoots(t *testing.T) {
	for _, layout := range []string{"canonical", "ancestor alias", "root alias"} {
		for _, scope := range []string{"workspace omitted", "workspace explicit", "project absolute", "project relative"} {
			t.Run(layout+"/"+scope, func(t *testing.T) {
				s, root, alias := removalRootFixture(t, layout, strings.HasPrefix(scope, "project"))
				original := "keep root contents"
				sentinel := filepath.Join(root, "keep.txt")
				if err := os.WriteFile(sentinel, []byte(original), 0600); err != nil {
					t.Fatal(err)
				}
				request := map[string]any{"path": root, "root": root}
				if scope == "workspace omitted" {
					request = map[string]any{"path": "."}
				} else if scope == "project relative" {
					request = map[string]any{"path": ".", "root": filepath.Base(root)}
				}
				result := runtimeRPC(t, s, "remove_path", request)
				if result.OK || !strings.Contains(result.Error, "cannot remove workspace root") {
					t.Fatalf("root protection=%+v", result)
				}
				if info, err := os.Stat(root); err != nil || !info.IsDir() {
					t.Fatalf("root removed: %v", err)
				}
				if content, err := os.ReadFile(sentinel); err != nil || string(content) != original {
					t.Fatalf("root contents changed: %q %v", content, err)
				}
				if alias != "" {
					if info, err := os.Lstat(alias); err != nil || info.Mode()&os.ModeSymlink == 0 {
						t.Fatalf("root alias removed: %v", err)
					}
				}
			})
		}
	}
}

func TestRemovePathKeepsChildAndSymlinkLeafSemantics(t *testing.T) {
	for _, layout := range []string{"canonical", "ancestor alias", "root alias"} {
		for _, kind := range []string{"file", "directory", "link to root", "link outside"} {
			t.Run(layout+"/"+kind, func(t *testing.T) {
				if strings.HasPrefix(kind, "link") && runtime.GOOS == "windows" {
					t.Skip("symlink creation requires local Windows privilege")
				}
				s, root, _ := removalRootFixture(t, layout, false)
				rootSentinel := filepath.Join(root, "keep.txt")
				if err := os.WriteFile(rootSentinel, []byte("keep root"), 0600); err != nil {
					t.Fatal(err)
				}
				outside := t.TempDir()
				outsideSentinel := filepath.Join(outside, "keep.txt")
				if err := os.WriteFile(outsideSentinel, []byte("keep outside"), 0600); err != nil {
					t.Fatal(err)
				}
				child := filepath.Join(root, "child")
				switch kind {
				case "file":
					if err := os.WriteFile(child, []byte("remove"), 0600); err != nil {
						t.Fatal(err)
					}
				case "directory":
					if err := os.Mkdir(child, 0755); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(child, "nested.txt"), []byte("remove"), 0600); err != nil {
						t.Fatal(err)
					}
				default:
					target := outside
					if kind == "link to root" {
						target = root
					}
					if err := os.Symlink(target, child); err != nil {
						t.Fatal(err)
					}
				}
				// Omitted Root uses the configured workspace; explicit Root uses the same
				// selected root. Both must unlink a symlink leaf without following it.
				request := map[string]any{"path": child}
				if kind == "directory" || kind == "link outside" {
					request["root"] = root
				}
				result := runtimeRPC(t, s, "remove_path", request)
				if !result.OK {
					t.Fatalf("child removal failed: %+v", result)
				}
				if _, err := os.Lstat(child); !os.IsNotExist(err) {
					t.Fatalf("child still exists: %v", err)
				}
				for path, want := range map[string]string{rootSentinel: "keep root", outsideSentinel: "keep outside"} {
					if content, err := os.ReadFile(path); err != nil || string(content) != want {
						t.Fatalf("symlink target or root changed: %s %q %v", path, content, err)
					}
				}
			})
		}
	}
}

func TestRemovePathPreservesConfiguredRootSymlinkThroughParentAlias(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege")
	}
	// Keep the configured root spelling canonical except for the intended leaf
	// symlink, even when the OS temporary directory itself is an alias.
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(base, "target")
	if err := os.Mkdir(target, 0755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(target, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("keep workspace"), 0600); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(base, "workspace")
	if err := os.Symlink(target, workspace); err != nil {
		t.Fatal(err)
	}
	parentAlias := filepath.Join(base, "parent-alias")
	if err := os.Symlink(base, parentAlias); err != nil {
		t.Fatal(err)
	}
	s := &Server{workspace: workspace, home: base}
	result := runtimeRPC(t, s, "remove_path", map[string]any{"path": filepath.Join(parentAlias, "workspace")})
	if result.OK || !strings.Contains(result.Error, "cannot remove workspace root") {
		t.Fatalf("configured root alias lost protection: %+v", result)
	}
	if info, err := os.Lstat(workspace); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("configured root alias removed: %v", err)
	}
	if content, err := os.ReadFile(sentinel); err != nil || string(content) != "keep workspace" {
		t.Fatalf("workspace target changed: %q %v", content, err)
	}
}

func TestRemovePathAllowsHomeChildWhenConfiguredWorkspaceIsMissing(t *testing.T) {
	home := t.TempDir()
	workspace := filepath.Join(home, "missing-workspace")
	child := filepath.Join(home, "child.txt")
	if err := os.WriteFile(child, []byte("remove"), 0600); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(home, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	s := &Server{workspace: workspace, home: home}
	result := runtimeRPC(t, s, "remove_path", map[string]any{"path": child})
	if !result.OK {
		t.Fatalf("allowed home child removal failed: %+v", result)
	}
	if _, err := os.Lstat(child); !os.IsNotExist(err) {
		t.Fatalf("child still exists: %v", err)
	}
	if content, err := os.ReadFile(sentinel); err != nil || string(content) != "keep" {
		t.Fatalf("home contents changed: %q %v", content, err)
	}
	if _, err := os.Lstat(workspace); !os.IsNotExist(err) {
		t.Fatalf("missing workspace created: %v", err)
	}
}
