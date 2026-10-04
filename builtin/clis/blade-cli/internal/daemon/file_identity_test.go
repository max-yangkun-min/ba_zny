package daemon

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestPathInfoCanonicalMutationTargets(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolution")
	}
	for _, kind := range []string{"existing leaf", "new child", "dangling leaf", "dangling parent", "external alias", "external absolute"} {
		t.Run(kind, func(t *testing.T) {
			workspace := t.TempDir()
			targetDir := filepath.Join(workspace, "data")
			if kind == "external alias" || kind == "external absolute" {
				targetDir = t.TempDir()
			}
			if err := os.MkdirAll(targetDir, 0755); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(targetDir, "report.csv")
			alias := filepath.Join(workspace, "alias.csv")
			exists := kind == "existing leaf" || kind == "external alias"
			if exists {
				if err := os.WriteFile(target, []byte("old"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			linkTarget := target
			switch kind {
			case "new child":
				alias = filepath.Join(workspace, "alias", "new", "report.csv")
				target = filepath.Join(targetDir, "new", "report.csv")
				if err := os.Symlink(targetDir, filepath.Join(workspace, "alias")); err != nil {
					t.Fatal(err)
				}
			case "dangling parent":
				alias = filepath.Join(workspace, "alias", "report.csv")
				target = filepath.Join(targetDir, "missing", "report.csv")
				if err := os.Symlink(filepath.Join(targetDir, "missing"), filepath.Join(workspace, "alias")); err != nil {
					t.Fatal(err)
				}
			case "external absolute":
				alias = target
			default:
				if kind == "dangling leaf" {
					linkTarget = filepath.Join("data", "report.csv")
				}
				if err := os.Symlink(linkTarget, alias); err != nil {
					t.Fatal(err)
				}
			}
			s := &Server{workspace: workspace, home: workspace}
			raw, _ := json.Marshal(listDirParams{Path: alias, AgentAccess: true})
			result := s.dispatch(request{Method: "path_info", Params: raw})
			if !result.OK {
				t.Fatalf("path_info=%+v", result)
			}
			info := result.Result.(daemonrpc.PathInfo)
			want, _ := canonicalRuntimePath(target)
			if info.CanonicalPath != want || info.Exists != exists {
				t.Fatalf("info=%v want path %q exists %v", info, want, exists)
			}
			// Missing parent links cannot be created by MkdirAll; identity lookup itself
			// must still report their target without claiming the file exists.
			if kind != "dangling parent" {
				raw, _ = json.Marshal(writeFileParams{Path: alias, AgentAccess: true, ContentBase64: base64.StdEncoding.EncodeToString([]byte("new"))})
				written := s.dispatch(request{Method: "write_file", Params: raw})
				if !written.OK {
					t.Fatalf("write=%+v", written)
				}
				data, err := os.ReadFile(target)
				if err != nil || string(data) != "new" {
					t.Fatalf("actual target=%q err=%v", data, err)
				}
			}
		})
	}
}

func TestPathInfoKeepsPlatformConfinement(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	s := &Server{workspace: workspace, home: workspace}
	for _, params := range []listDirParams{{Path: outside}, {Path: outside, Root: workspace, AgentAccess: true}} {
		raw, _ := json.Marshal(params)
		if result := s.dispatch(request{Method: "path_info", Params: raw}); result.OK {
			t.Fatalf("platform confinement bypassed: %+v", params)
		}
	}
}

func TestCanonicalMutationIdentityRejectsCyclesAndProtectsRuntime(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolution")
	}
	s := lifecycleServer(t)
	left := filepath.Join(s.workspace, "left")
	right := filepath.Join(s.workspace, "right")
	if err := os.Symlink(right, left); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(left, right); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{left, filepath.Join(left, "new")} {
		if _, err := canonicalRuntimePath(name); err == nil {
			t.Fatalf("cycle accepted: %s", name)
		}
	}
	target := filepath.Join(s.runtimeRoot("session-1"), "new", "SKILL.md")
	alias := filepath.Join(s.workspace, "dangling.md")
	if err := os.Symlink(target, alias); err != nil {
		t.Fatal(err)
	}
	result := runtimeRPC(t, s, "write_file", map[string]any{"path": alias, "agent_access": true, "content_base64": base64.StdEncoding.EncodeToString([]byte("invalid"))})
	if result.OK || result.Code != "runtime_scope_required" {
		t.Fatalf("dangling link bypassed runtime fence: %+v", result)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("protected target mutated: %v", err)
	}
}

func TestCanonicalDanglingTargetResolvesLinksBeforeParentComponents(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolution")
	}
	for _, relative := range []bool{true, false} {
		t.Run(map[bool]string{true: "relative", false: "absolute"}[relative], func(t *testing.T) {
			workspace := t.TempDir()
			skill := filepath.Join(workspace, "skill_data")
			subdir := filepath.Join(skill, "subdir")
			if err := os.MkdirAll(subdir, 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(subdir, filepath.Join(workspace, "dir-link")); err != nil {
				t.Fatal(err)
			}
			linkTarget := "dir-link/../SKILL.md"
			if !relative {
				linkTarget = workspace + "/" + linkTarget
			}
			alias := filepath.Join(workspace, "alias.md")
			if err := os.Symlink(linkTarget, alias); err != nil {
				t.Fatal(err)
			}
			canonicalSkill, err := filepath.EvalSymlinks(skill)
			if err != nil {
				t.Fatal(err)
			}
			want := filepath.Join(canonicalSkill, "SKILL.md")
			canonical, err := canonicalRuntimePath(alias)
			if err != nil || canonical != want {
				t.Fatalf("canonical=%q want=%q err=%v", canonical, want, err)
			}
			if err := os.WriteFile(alias, []byte("actual mutation"), 0600); err != nil {
				t.Fatal(err)
			}
			content, err := os.ReadFile(canonical)
			if err != nil || string(content) != "actual mutation" {
				t.Fatalf("identity differs from kernel target: %q %v", content, err)
			}
		})
	}
}
