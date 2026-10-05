package execution

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	hostSandbox "github.com/blade-hq/blade-agent/ba/internal/host/sandbox"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestColdWorkspaceFilesNeverConnectDocker(t *testing.T) {
	t.Setenv("DOCKER_HOST", "unsupported://must-not-connect")
	root := t.TempDir()
	spec := serverapi.RunSpec{RuntimeType: "sandbox", UserID: "alice", SessionID: "s1", SandboxSpec: &hostSandbox.Spec{Mounts: []hostSandbox.Mount{{Source: root, Target: "/root"}}}}
	environment, err := Open(context.Background(), spec, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer environment.Close()
	if err = environment.EnsureRunning(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err = environment.WriteFile(context.Background(), "/root/report.txt", []byte("daily report")); err != nil {
		t.Fatal(err)
	}
	page, err := environment.ReadText(context.Background(), "/root/report.txt", 0, 10)
	if err != nil || page.TotalLines != 1 || page.Content != "     1\tdaily report" {
		t.Fatalf("page=%+v err=%v", page, err)
	}
	if data, err := environment.ReadFile(context.Background(), "/root/report.txt", 11); err == nil || data != nil {
		t.Fatalf("oversized read returned a successful prefix: %q, %v", data, err)
	}
	if data, err := environment.ReadFile(context.Background(), "/root/report.txt", 12); err != nil || string(data) != "daily report" {
		t.Fatalf("exact-limit read=%q err=%v", data, err)
	}
	entries, err := environment.List(context.Background(), "/root")
	if err != nil || len(entries) != 1 || entries[0].Name != "report.txt" {
		t.Fatalf("entries=%+v err=%v", entries, err)
	}
	info, err := environment.Stat(context.Background(), "/root/report.txt")
	if err != nil || !info.Exists || info.Size != 12 {
		t.Fatalf("info=%+v err=%v", info, err)
	}
	outside := t.TempDir()
	if err = os.WriteFile(filepath.Join(outside, "secret"), []byte("other user"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(outside, filepath.Join(root, "escape")); err != nil {
		t.Fatal(err)
	}
	if _, err = environment.ReadFile(context.Background(), "/root/escape/secret", 100); !errors.Is(err, workspace.ErrSymlink) && !errors.Is(err, workspace.ErrOutsideRoot) {
		t.Fatalf("cross-user read err=%v", err)
	}
	if err = environment.WriteFile(context.Background(), "/root/escape/secret", []byte("overwrite")); !errors.Is(err, workspace.ErrSymlink) && !errors.Is(err, workspace.ErrOutsideRoot) {
		t.Fatalf("cross-user write err=%v", err)
	}
	entries, err = environment.List(context.Background(), "/root")
	if err != nil || len(entries) != 2 {
		t.Fatalf("safe symlink entry broke listing: %+v, %v", entries, err)
	}
	for _, entry := range entries {
		if entry.Name == "escape" && entry.IsDir {
			t.Fatal("listing followed a cross-user directory symlink")
		}
	}
	if _, err = environment.ReadFile(context.Background(), "/etc/passwd", 100); !errors.Is(err, errRuntimePath) {
		t.Fatalf("unmapped path err=%v", err)
	}
}
func TestBuiltinMountOverridesWritableHome(t *testing.T) {
	home, skills := t.TempDir(), t.TempDir()
	s := &lazySandbox{spec: serverapi.RunSpec{UserID: "alice", SessionID: "s1", SandboxSpec: &hostSandbox.Spec{Mounts: []hostSandbox.Mount{{Source: home, Target: "/root"}, {Source: skills, Target: "/root/.agents/skills", Readonly: true}}}}}
	if err := os.WriteFile(filepath.Join(skills, "SKILL.md"), []byte("instructions"), 0600); err != nil {
		t.Fatal(err)
	}
	data, err := s.ReadFile(context.Background(), "/root/.agents/skills/SKILL.md", 100)
	if err != nil || string(data) != "instructions" {
		t.Fatalf("data=%s err=%v", data, err)
	}
	if err = s.WriteFile(context.Background(), "/root/.agents/skills/SKILL.md", []byte("replace")); err == nil {
		t.Fatal("readonly builtin mount accepted a write")
	}
}
