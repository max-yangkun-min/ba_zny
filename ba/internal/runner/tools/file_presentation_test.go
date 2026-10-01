package tools

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestWritePresentationAndArtifactEligibility(t *testing.T) {
	for _, tc := range []struct {
		name, namespace, cwd, home, filename, wantPath, wantType, guidance string
		binary                                                             bool
	}{
		{"csv", "sandbox", "/workspace/project", "/root", "reports/report.csv", "reports/report.csv", "text/csv", "", false},
		{"docx", "sandbox", "/workspace/project", "/root", "report.docx", "report.docx", artifactContentTypes[".docx"], "", true},
		{"pptx", "sandbox", "/workspace/project", "/root", "report.pptx", "report.pptx", artifactContentTypes[".pptx"], "", true},
		{"image", "sandbox", "/workspace/project", "/root", "chart.png", "chart.png", "image/png", "", true},
		{"home", "sandbox", "/root/projects/report", "/root", "/root/report.csv", "/root/report.csv", "text/csv", "我的文件", false},
		{"container only", "sandbox", "/workspace/project", "/root", "/tmp/report.csv", "", "", "文件面板管理范围之外", false},
		{"native inside", "native", `C:\work`, `C:\Users\alice`, `reports\report.csv`, "reports/report.csv", "text/csv", "", false},
		{"native outside", "native", `C:\work`, `C:\Users\alice`, `C:\Users\alice\report.csv`, "", "", "文件面板管理范围之外", false},
		{"hidden", "sandbox", "/workspace/project", "/root", ".draft/report.md", ".draft/report.md", "text/markdown", "文件树会自动隐藏", false},
		{"plan", "sandbox", "/workspace/project", "/root", "PLAN.yaml", "", "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := &taggedWriteEnvironment{}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: tc.cwd, WorkspaceRoot: tc.cwd, PathNamespace: tc.namespace, RuntimeHome: tc.home}}
			result := d.Call(context.Background(), "root", "Write", "write", map[string]any{"path": tc.filename, "content": "报告"})
			if result.IsError || !strings.Contains(result.Output, "已写入 2 字符到 ") || !strings.Contains(result.Output, tc.guidance) {
				t.Fatalf("Write=%+v", result)
			}
			artifact, _ := result.Metadata["artifact"].(map[string]any)
			if tc.wantPath == "" {
				if artifact != nil {
					t.Fatalf("unopenable artifact=%v", artifact)
				}
			} else {
				content := "报告"
				if tc.binary {
					content = ""
				}
				want := map[string]any{"file_path": tc.wantPath, "content_type": tc.wantType, "title": d.fileBasename(tc.filename), "content": content}
				if !reflect.DeepEqual(artifact, want) {
					t.Fatalf("artifact=%v want=%v", artifact, want)
				}
			}
			if (tc.namespace == "native" || tc.name == "container only") && len(env.tags) != 0 {
				t.Fatalf("nonmapped/native file received tags=%v", env.tags)
			}
		})
	}
	d := &Dispatcher{execution: &fakeEnvironment{fileErr: errors.New("write failed")}, spec: serverapi.RunSpec{CWD: "/workspace/project"}}
	if result := d.Call(context.Background(), "root", "Write", "failed", map[string]any{"path": "report.csv", "content": "report"}); !result.IsError || result.Metadata != nil {
		t.Fatalf("failed Write produced success effects=%+v", result)
	}
}

func TestReadEditShareChecksumCRLFAndSuccessFeedback(t *testing.T) {
	env := &planWriteEnv{content: []byte("first\r\nsecond\r\nfirst\r\n")}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace/project"}}
	ctx := context.Background()
	read := d.Call(ctx, "root", "Read", "read", map[string]any{"path": "report.txt"})
	result := d.Call(ctx, "root", "Edit", "edit", map[string]any{"path": "report.txt", "expected_checksum": read.Metadata["checksum"], "edits": []any{map[string]any{"old_text": "first\r\n", "new_text": "updated\r\n", "all": true}}})
	if result.IsError || string(env.content) != "updated\nsecond\nupdated\n" || !strings.Contains(result.Output, "完成 2 处替换。[checksum: "+checksum(string(env.content))+"]") || result.Metadata["artifact"] != nil {
		t.Fatalf("Read=%+v Edit=%+v content=%q", read, result, env.content)
	}
	read = d.Call(ctx, "root", "Read", "reread", map[string]any{"path": "report.txt"})
	if read.Metadata["checksum"] != result.Metadata["checksum"] {
		t.Fatalf("Read/Edit checksum mismatch: %v/%v", read.Metadata, result.Metadata)
	}
	before := env.writes
	result = d.Call(ctx, "root", "Edit", "stale", map[string]any{"path": "report.txt", "expected_checksum": "stale", "edits": []any{map[string]any{"old_text": "updated", "new_text": "wrong"}}})
	if !result.IsError || result.Metadata != nil || env.writes != before {
		t.Fatalf("stale Edit effects=%+v", result)
	}
}

func TestReadEditSharePythonReplacementChecksum(t *testing.T) {
	for _, tc := range []struct {
		name    string
		raw     []byte
		decoded string
	}{
		{"invalid bytes", []byte{0xff, 0xff}, "��"},
		{"incomplete prefix", []byte{0xe2, 0x82}, "�"},
		{"invalid continuation", []byte{0xe2, 0x82, 'A'}, "�A"},
		{"stray continuation", []byte{0xe2, 'A', 0x82}, "�A�"},
		{"surrogate", []byte{0xed, 0xa0, 0x80}, "���"},
		{"overlong", []byte{0xc0, 0xaf}, "��"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := &planWriteEnv{content: append(append([]byte(nil), tc.raw...), []byte("\r\nold\r\n")...)}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace"}}
			ctx := context.Background()
			read := d.Call(ctx, "root", "Read", "read", map[string]any{"path": "report.txt"})
			if read.Metadata["checksum"] != checksum(tc.decoded+"\r\nold\r\n") {
				t.Fatalf("replacement checksum=%v", read.Metadata)
			}
			result := d.Call(ctx, "root", "Edit", "edit", map[string]any{"path": "report.txt", "expected_checksum": read.Metadata["checksum"], "edits": []any{map[string]any{"old_text": "old", "new_text": "new"}}})
			if result.IsError || string(env.content) != tc.decoded+"\nnew\n" {
				t.Fatalf("Read=%+v Edit=%+v content=%q", read, result, env.content)
			}
		})
	}
}

func TestPlanningWriteRestoresParsedStepFeedback(t *testing.T) {
	env := &planWriteEnv{}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{Mode: "planning", CWD: "/workspace", WorkspaceRoot: "/workspace"}}
	result := d.write(context.Background(), "plan", map[string]any{"file_path": "PLAN.yaml", "content": "title: 项目\nobjective: 交付\nsteps:\n  - label: 准备\n    skill: demo\n    children:\n      - label: 检查\n"})
	if result.IsError || !strings.Contains(result.Output, "解析结果: 共识别 2 个步骤\n  - 1. 准备 [[demo]]\n    - 1.1. 检查") || result.Metadata["artifact"] != nil {
		t.Fatalf("plan feedback=%+v", result)
	}
}

func TestOfficeReadResolvesRuntimePathBeforeShellQuoting(t *testing.T) {
	for _, tc := range []struct{ name, cwd, home, namespace, filename, resolved string }{
		{"sandbox home", "/workspace/project", "/root", "sandbox", "$HOME/report.docx", "/root/report.docx"},
		{"sandbox relative", "/workspace/project", "/root", "sandbox", "reports/report.xlsx", "/workspace/project/reports/report.xlsx"},
		{"native home", `C:\work`, `C:\Users\alice`, "native", `$HOME/report.pptx`, `C:\Users\alice\report.pptx`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := &fakeEnvironment{finalOutput: "Document text"}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: tc.cwd, RuntimeHome: tc.home, PathNamespace: tc.namespace}}
			result := d.Call(context.Background(), "root", "Read", "office", map[string]any{"path": tc.filename})
			if result.IsError || !strings.Contains(env.command.Text, "officecli view "+shellQuote(tc.resolved)+" text --max-lines 200") {
				t.Fatalf("result=%+v command=%q", result, env.command.Text)
			}
		})
	}
}
