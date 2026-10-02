package tools

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestSkillMDSharedPythonContract(t *testing.T) {
	data, err := os.ReadFile("testdata/skill_md_contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []struct {
		Name     string `json:"name"`
		Content  string `json:"content"`
		Feedback string `json:"feedback"`
		Error    string `json:"error"`
	}
	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range fixtures {
		t.Run(fixture.Name, func(t *testing.T) {
			feedback, err := validateSkillMD(fixture.Content)
			if fixture.Error != "" {
				matches := err != nil && err.Error() == fixture.Error
				if fixture.Error == "SKILL.md 的 YAML frontmatter 不合法：" {
					matches = err != nil && strings.HasPrefix(err.Error(), fixture.Error)
				}
				if !matches || feedback != "" {
					t.Fatalf("feedback=%q error=%v; want %q", feedback, err, fixture.Error)
				}
			} else if err != nil || feedback != fixture.Feedback {
				t.Fatalf("feedback=%q error=%v; want %q", feedback, err, fixture.Feedback)
			}
		})
	}
}

func TestFileChangeMetadataUsesRuntimeWorkspace(t *testing.T) {
	for _, tc := range []struct{ name, cwd, root, namespace, filename, want string }{
		{"nested", "/workspace/project", "/workspace/project", "sandbox", "docs/a.md", "docs/a.md"},
		{"absolute", "/workspace/project", "/workspace/project", "sandbox", "/workspace/project/docs/a.md", "docs/a.md"},
		{"cwd below root", "/workspace/project/docs", "/workspace/project", "sandbox", "a.md", "docs/a.md"},
		{"outside", "/workspace/project", "/workspace/project", "sandbox", "../other/a.md", ""},
		{"sibling prefix", "/workspace/project", "/workspace/project", "sandbox", "/workspace/project2/a.md", ""},
		{"home", "/workspace/project", "/workspace/project", "sandbox", "$HOME/a.md", ""},
		{"windows", `C:\Users\alice\project`, `C:\Users\alice\project`, "native", `docs\a.md`, "docs/a.md"},
		{"windows case", `C:\Users\alice\project`, `C:\Users\alice\project`, "native", `c:\users\ALICE\project\docs\a.md`, "docs/a.md"},
		{"windows outside", `C:\Users\alice\project`, `C:\Users\alice\project`, "native", `D:\docs\a.md`, ""},
		{"unc", `\\server\share\project`, `\\server\share\project`, "native", `docs\a.md`, "docs/a.md"},
		{"native posix", "/Users/alice/project", "/Users/alice/project", "native", `docs/a.md`, "docs/a.md"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := &Dispatcher{spec: serverapi.RunSpec{CWD: tc.cwd, WorkspaceRoot: tc.root, PathNamespace: tc.namespace, RuntimeHome: "/home/alice"}}
			metadata := d.fileChangeMetadata(tc.filename, d.workspaceRoot())
			if metadata["workspace_changed"] != true || metadata["path"] != d.resolvePath(tc.filename) {
				t.Fatalf("metadata=%v", metadata)
			}
			paths, exists := metadata["changed_paths"]
			if tc.want == "" && exists || tc.want != "" && !reflect.DeepEqual(paths, []string{tc.want}) {
				t.Fatalf("paths=%v, want %q", paths, tc.want)
			}
		})
	}
}

func TestWriteFileTagNormalization(t *testing.T) {
	d := &Dispatcher{}
	for _, tc := range []struct {
		name  string
		value any
		want  []string
	}{
		{"omitted", nil, []string{"AI 生成"}},
		{"empty", []any{}, []string{"AI 生成"}},
		{"json", `["测试", "文档"]`, []string{"测试", "文档"}},
		{"business", []any{" 报告  初稿 ", "报告 初稿", "", strings.Repeat("好", 30), "财务", "extra"}, []string{"报告 初稿", strings.Repeat("好", 24), "财务"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := d.writeFileTags(tc.value); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("tags=%v want=%v", got, tc.want)
			}
		})
	}
	for _, spec := range []serverapi.RunSpec{{PathNamespace: "native"}, {RuntimeType: "daemon"}} {
		d.spec = spec
		if tags := d.writeFileTags([]any{"财务"}); len(tags) != 0 {
			t.Fatalf("native write tags=%v", tags)
		}
	}
}

type taggedWriteEnvironment struct {
	planWriteEnv
	tags []string
}

func (e *taggedWriteEnvironment) WriteFile(ctx context.Context, filename string, content []byte, tags ...string) error {
	e.tags = append([]string(nil), tags...)
	return e.planWriteEnv.WriteFile(ctx, filename, content)
}

func TestWritePassesTagsButEditAndNativeDoNot(t *testing.T) {
	for _, tc := range []struct {
		name, namespace string
		tags            any
		want            []string
	}{
		{"sandbox default", "sandbox", nil, []string{"AI 生成"}},
		{"sandbox business", "sandbox", []any{" 财务  报告 ", "财务 报告"}, []string{"财务 报告"}},
		{"native default", "native", nil, nil},
		{"native business", "native", []any{"财务"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := &taggedWriteEnvironment{}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace", PathNamespace: tc.namespace}}
			ctx := context.Background()
			result := d.Call(ctx, "root", "Write", "write", map[string]any{"path": "docs/report.md", "content": "report", "tags": tc.tags})
			if result.IsError || !reflect.DeepEqual(env.tags, tc.want) || !reflect.DeepEqual(result.Metadata["changed_paths"], []string{"docs/report.md"}) {
				t.Fatalf("Write=%+v tags=%v want=%v", result, env.tags, tc.want)
			}
			result = d.Call(ctx, "root", "Edit", "edit", map[string]any{"path": "docs/report.md", "edits": []any{map[string]any{"old_text": "report", "new_text": "edited"}}})
			if result.IsError || len(env.tags) != 0 {
				t.Fatalf("Edit=%+v tags=%v", result, env.tags)
			}
		})
	}
}

func TestSkillFileWriteAndEditValidateBeforeMutation(t *testing.T) {
	valid := "---\nname: demo\ndescription: useful\n---\n## 何时使用\nAlways\n## 执行流程\n```mermaid\nflowchart TD\nA-->B\n```\n"
	for _, namespace := range []string{"sandbox", "native"} {
		t.Run(namespace, func(t *testing.T) {
			env := &planWriteEnv{content: []byte(valid)}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace", WorkspaceRoot: "/workspace", PathNamespace: namespace}}
			ctx := context.Background()
			result := d.Call(ctx, "root", "builtin:Write", "write", map[string]any{"path": "skill_data/SKILL.md", "content": "invalid"})
			if !result.IsError || env.writes != 0 || string(env.content) != valid {
				t.Fatalf("invalid Write mutated file: result=%+v writes=%d", result, env.writes)
			}
			result = d.Call(ctx, "root", "builtin:Edit", "edit", map[string]any{"path": "skill_data/SKILL.md", "edits": []any{map[string]any{"old_text": "## 何时使用", "new_text": "## 使用说明"}}})
			if !result.IsError || !strings.Contains(result.Output, "已回滚本次编辑") || env.writes != 0 || string(env.content) != valid {
				t.Fatalf("invalid Edit mutated file: result=%+v writes=%d", result, env.writes)
			}
			result = d.Call(ctx, "root", "Write", "write", map[string]any{"path": "skill_data/SKILL.md", "content": valid})
			if result.IsError || env.writes != 1 || !strings.Contains(result.Output, "解析结果: 技能名称 demo") {
				t.Fatalf("valid Write=%+v writes=%d", result, env.writes)
			}
			result = d.Call(ctx, "root", "Edit", "edit", map[string]any{"path": "skill_data/SKILL.md", "edits": []any{map[string]any{"old_text": "Always", "new_text": "Sometimes"}}})
			if result.IsError || env.writes != 2 || !strings.Contains(result.Output, "解析结果: 技能名称 demo") || !reflect.DeepEqual(result.Metadata["changed_paths"], []string{"skill_data/SKILL.md"}) {
				t.Fatalf("valid Edit=%+v writes=%d", result, env.writes)
			}
			result = d.Call(ctx, "root", "Write", "write", map[string]any{"path": "other/SKILL.md", "content": "ordinary markdown"})
			if result.IsError || env.writes != 3 {
				t.Fatalf("ordinary markdown received skill-editor validation: %+v", result)
			}
		})
	}
}
