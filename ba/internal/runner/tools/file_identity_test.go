package tools

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type fileIdentityEnvironment struct {
	planWriteEnv
	canonical                        map[string]string
	failPath                         string
	statErr                          error
	statPaths, readPaths, writePaths []string
}

func (e *fileIdentityEnvironment) Stat(_ context.Context, name string) (execution.FileInfo, error) {
	e.statPaths = append(e.statPaths, name)
	if name == e.failPath {
		return execution.FileInfo{}, e.statErr
	}
	canonical, ok := e.canonical[name]
	if !ok {
		canonical = filepath.Clean(name)
	}
	// Canonical identity is required even before a new file exists.
	return execution.FileInfo{CanonicalPath: canonical}, nil
}
func (e *fileIdentityEnvironment) ReadFile(ctx context.Context, name string, n int) ([]byte, error) {
	e.readPaths = append(e.readPaths, name)
	return e.planWriteEnv.ReadFile(ctx, name, n)
}
func (e *fileIdentityEnvironment) WriteFile(ctx context.Context, name string, content []byte, tags ...string) error {
	e.writePaths = append(e.writePaths, name)
	return e.planWriteEnv.WriteFile(ctx, name, content, tags...)
}

func TestSandboxSkillAliasesValidateCanonicalTargetBeforeMutation(t *testing.T) {
	const valid = "---\nname: demo\ndescription: useful\n---\n## 何时使用\nAlways\n## 执行流程\n```mermaid\nflowchart TD\nA-->B\n```\n"
	for _, alias := range []string{"alias.md", "aliasdir/SKILL.md"} {
		for _, tool := range []string{"Write", "Edit"} {
			t.Run(tool+"/"+alias, func(t *testing.T) {
				requested := "/workspace/" + alias
				canonical := "/workspace/skill_data/SKILL.md"
				env := &fileIdentityEnvironment{planWriteEnv: planWriteEnv{content: []byte(valid)}, canonical: map[string]string{requested: canonical}}
				d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace", WorkspaceRoot: "/workspace", PathNamespace: "sandbox"}}
				args := map[string]any{"path": alias, "content": "invalid", "edits": []any{map[string]any{"old_text": "## 何时使用", "new_text": "## 使用说明"}}}
				result := d.Call(context.Background(), "root", tool, "invalid", args)
				if !result.IsError || env.writes != 0 || string(env.content) != valid || result.Metadata != nil {
					t.Fatalf("invalid alias mutated: result=%+v writes=%d", result, env.writes)
				}
				args["content"] = valid
				args["edits"] = []any{map[string]any{"old_text": "Always", "new_text": "Sometimes"}}
				result = d.Call(context.Background(), "root", tool, "valid", args)
				if result.IsError || env.writes != 1 || !reflect.DeepEqual(result.Metadata["changed_paths"], []string{"skill_data/SKILL.md"}) || !strings.Contains(result.Output, "解析结果: 技能名称 demo") {
					t.Fatalf("canonical feedback=%+v writes=%d", result, env.writes)
				}
				if !reflect.DeepEqual(env.writePaths, []string{requested}) {
					t.Fatalf("I/O redirected to feedback path: %v", env.writePaths)
				}
				for _, readPath := range env.readPaths {
					if readPath != requested {
						t.Fatalf("read redirected: %s", readPath)
					}
				}
				if tool == "Write" {
					artifact := result.Metadata["artifact"].(map[string]any)
					if artifact["file_path"] != "skill_data/SKILL.md" || artifact["title"] != "SKILL.md" {
						t.Fatalf("artifact=%v", artifact)
					}
				}
			})
		}
	}
}

func TestSandboxMutationMetadataUsesCanonicalWorkspaceAndTarget(t *testing.T) {
	for _, tc := range []struct{ name, input, target, root, wantPath string }{
		{"file alias", "alias.csv", "/workspace/data/report.csv", "/workspace", "data/report.csv"},
		{"new file via parent", "alias/new/report.csv", "/workspace/data/new/report.csv", "/workspace", "data/new/report.csv"},
		{"external target", "alias.csv", "/tmp/report.csv", "/workspace", ""},
		{"external absolute", "/tmp/report.csv", "/tmp/report.csv", "/workspace", ""},
		{"external alias inward", "/tmp/alias.csv", "/workspace/data/report.csv", "/workspace", "data/report.csv"},
		{"aliased workspace", "alias.csv", "/real/project/data/report.csv", "/real/project", "data/report.csv"},
	} {
		for _, tool := range []string{"Write", "Edit"} {
			t.Run(tool+"/"+tc.name, func(t *testing.T) {
				env := &fileIdentityEnvironment{planWriteEnv: planWriteEnv{content: []byte("old")}}
				d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace", WorkspaceRoot: "/workspace", PathNamespace: "sandbox"}}
				requested := d.resolvePath(tc.input)
				env.canonical = map[string]string{requested: tc.target, "/workspace": tc.root}
				result := d.Call(context.Background(), "root", tool, "change", map[string]any{"path": tc.input, "content": "new", "edits": []any{map[string]any{"old_text": "old", "new_text": "new"}}})
				if result.IsError || env.writes != 1 || result.Metadata["path"] != tc.target || !reflect.DeepEqual(env.writePaths, []string{requested}) {
					t.Fatalf("result=%+v write paths=%v", result, env.writePaths)
				}
				paths, present := result.Metadata["changed_paths"]
				if tc.wantPath == "" && present || tc.wantPath != "" && !reflect.DeepEqual(paths, []string{tc.wantPath}) {
					t.Fatalf("wrong cache key: %v want %q", paths, tc.wantPath)
				}
				artifact, _ := result.Metadata["artifact"].(map[string]any)
				if tool == "Write" && tc.wantPath != "" {
					if artifact["file_path"] != tc.wantPath || artifact["title"] != "report.csv" || artifact["content_type"] != "text/csv" {
						t.Fatalf("artifact=%v", artifact)
					}
				} else if artifact != nil {
					t.Fatalf("unexpected artifact=%v", artifact)
				}
				if !reflect.DeepEqual(env.statPaths, []string{requested, "/workspace"}) {
					t.Fatalf("identity was not resolved once: %v", env.statPaths)
				}
			})
		}
	}
}

func TestSandboxFileIdentityFailureStopsBeforeMutation(t *testing.T) {
	for _, tool := range []string{"Write", "Edit"} {
		for _, failed := range []string{"/workspace/alias.md", "/workspace"} {
			for _, statErr := range []error{errors.New("stat failed"), nil} {
				t.Run(tool+"/"+failed+"/"+map[bool]string{true: "error", false: "missing identity"}[statErr != nil], func(t *testing.T) {
					env := &fileIdentityEnvironment{planWriteEnv: planWriteEnv{content: []byte("old")}, failPath: failed, statErr: statErr}
					d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace", WorkspaceRoot: "/workspace", PathNamespace: "sandbox"}}
					result := d.Call(context.Background(), "root", tool, "failure", map[string]any{"path": "alias.md", "content": "invalid", "edits": []any{map[string]any{"old_text": "old", "new_text": "invalid"}}})
					if !result.IsError || result.Metadata != nil || env.writes != 0 || string(env.content) != "old" {
						t.Fatalf("identity failure was ignored: %+v writes=%d", result, env.writes)
					}
				})
			}
		}
	}
}

func TestNativeMutationRetainsLexicalIdentity(t *testing.T) {
	for _, root := range []string{"/Users/alice/project", `C:\Users\alice\project`, `\\server\share\project`} {
		for _, tool := range []string{"Write", "Edit"} {
			t.Run(tool+"/"+root, func(t *testing.T) {
				env := &fileIdentityEnvironment{planWriteEnv: planWriteEnv{content: []byte("old")}}
				d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: root, WorkspaceRoot: root, PathNamespace: "native"}}
				result := d.Call(context.Background(), "root", tool, "native", map[string]any{"path": "alias.md", "content": "new", "edits": []any{map[string]any{"old_text": "old", "new_text": "new"}}})
				if result.IsError || len(env.statPaths) != 0 || !reflect.DeepEqual(env.writePaths, []string{d.resolvePath("alias.md")}) || !reflect.DeepEqual(result.Metadata["changed_paths"], []string{"alias.md"}) {
					t.Fatalf("native contract changed: %+v stats=%v writes=%v", result, env.statPaths, env.writePaths)
				}
			})
		}
	}
}
