package cmd

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func startFakePBProcess(t *testing.T, projectDir string, port int) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(
		"sh",
		"-c",
		"while :; do sleep 1; done",
		"pocketbase",
		fmt.Sprintf("--http=127.0.0.1:%d", port),
	)
	cmd.Dir = projectDir
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	expectedPortArg := fmt.Sprintf("--http=127.0.0.1:%d", port)
	deadline := time.Now().Add(time.Second)
	for {
		raw, _ := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", cmd.Process.Pid))
		cmdline := strings.ReplaceAll(string(raw), "\x00", " ")
		if strings.Contains(cmdline, "pocketbase") && strings.Contains(cmdline, expectedPortArg) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("fake PocketBase process command line did not become ready: %q", cmdline)
		}
		time.Sleep(10 * time.Millisecond)
	}
	return cmd
}

func TestFreeTCPPort(t *testing.T) {
	p, err := freeTCPPort()
	if err != nil {
		t.Fatalf("freeTCPPort: %v", err)
	}
	if p <= 0 || p > 65535 {
		t.Fatalf("invalid port %d", p)
	}
}

func TestPBStateRoundTrip(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePBInstance(dir, &pbInstanceState{Port: 12345, PID: 999}); err != nil {
		t.Fatal(err)
	}
	got, err := readPBInstance(dir)
	if err != nil || got.Port != 12345 || got.PID != 999 {
		t.Fatalf("instance round-trip failed: %+v %v", got, err)
	}
	if err := writePBSuperuser(dir, &pbSuperuserCreds{Identity: "a@b.com", Password: "secret"}); err != nil {
		t.Fatal(err)
	}
	su, err := readPBSuperuser(dir)
	if err != nil || su.Identity != "a@b.com" || su.Password != "secret" {
		t.Fatalf("superuser round-trip failed: %+v %v", su, err)
	}
	// 凭据文件必须是 0600
	info, _ := os.Stat(filepath.Join(pbStateDir(dir), "superuser.json"))
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("superuser.json perm = %v, want 0600", info.Mode().Perm())
	}
}

func TestPBServeCommandPublishesStateBeforeExec(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	binDir := t.TempDir()
	fakePocketBase := filepath.Join(binDir, "pocketbase")
	if err := os.WriteFile(
		fakePocketBase,
		[]byte("#!/bin/sh\ncp .pb/instance.json .pb/state-seen-by-pocketbase.json\n"),
		0o755,
	); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+":"+os.Getenv("PATH"))

	cmd := newPBServeCommand(dir, 23456)
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	state, err := readPBInstance(dir)
	if err != nil {
		t.Fatal(err)
	}
	if state.Port != 23456 || state.PID != cmd.ProcessState.Pid() {
		t.Fatalf("published state = %+v, process pid = %d", state, cmd.ProcessState.Pid())
	}
	if _, err := os.Stat(filepath.Join(pbStateDir(dir), "state-seen-by-pocketbase.json")); err != nil {
		t.Fatalf("PocketBase exec did not observe published state: %v", err)
	}
}

func TestReadPBInstanceMissing(t *testing.T) {
	if _, err := readPBInstance(t.TempDir()); err == nil {
		t.Fatal("expected error for missing instance state")
	}
}

func TestEnsurePBGitignore(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(
		filepath.Join(dir, ".gitignore"),
		[]byte("# mention pb_data/ only\ncache/pb_data/\n# mention .pb/ only\ncache/.pb/\n"),
		0o644,
	); err != nil {
		t.Fatal(err)
	}
	if err := ensurePBGitignore(dir); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(filepath.Join(dir, ".gitignore"))
	text := string(data)
	hasExactLine := func(want string) bool {
		for _, line := range strings.Split(text, "\n") {
			if strings.TrimSpace(line) == want {
				return true
			}
		}
		return false
	}
	if !hasExactLine("pb_data/") || !hasExactLine(".pb/") {
		t.Fatalf("gitignore missing entries: %q", text)
	}
	// 幂等：再调一次不应重复追加
	if err := ensurePBGitignore(dir); err != nil {
		t.Fatal(err)
	}
	data2, _ := os.ReadFile(filepath.Join(dir, ".gitignore"))
	var exactPBDataLines int
	for _, line := range strings.Split(string(data2), "\n") {
		if strings.TrimSpace(line) == "pb_data/" {
			exactPBDataLines++
		}
	}
	if exactPBDataLines != 1 {
		t.Fatalf("gitignore not idempotent: %q", string(data2))
	}
}

func TestPidAliveSelf(t *testing.T) {
	if !pidAlive(os.Getpid()) {
		t.Fatal("current process should be alive")
	}
	if pidAlive(-1) {
		t.Fatal("negative pid should not be alive")
	}
}

func TestPbProcIsOursRejectsNonPocketbase(t *testing.T) {
	// 当前测试进程不是 pocketbase → 不该被认成本项目实例
	if pbProcIsOurs(os.Getpid(), 12345, t.TempDir()) {
		t.Fatal("non-pocketbase process should not be recognized as ours")
	}
	// 已死/不存在的 pid
	if pbProcIsOurs(999999, 12345, t.TempDir()) {
		t.Fatal("dead pid should not be ours")
	}
}

func TestPbProcIsOursAcceptsSymlinkedProjectPath(t *testing.T) {
	parent := t.TempDir()
	realDir := filepath.Join(parent, "real-project")
	linkDir := filepath.Join(parent, "linked-project")
	if err := os.Mkdir(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Fatal(err)
	}
	port, err := freeTCPPort()
	if err != nil {
		t.Fatal(err)
	}
	cmd := startFakePBProcess(t, linkDir, port)

	if !pbProcIsOurs(cmd.Process.Pid, port, linkDir) {
		t.Fatal("symlinked and physical project paths should identify the same process cwd")
	}
}

func TestInstanceRunningStalePid(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	// 记录一个"活着但不是 pocketbase"的 pid（当前进程），模拟容器重启后 pid 复用
	if err := writePBInstance(dir, &pbInstanceState{Port: 12345, PID: os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	if _, ok := instanceRunning(dir); ok {
		t.Fatal("陈旧记录（pid 非 pocketbase）必须判为未运行")
	}
}

func TestPBInstanceLockSerializesSameProject(t *testing.T) {
	dir := t.TempDir()
	first, err := acquirePBInstanceLock(dir)
	if err != nil {
		t.Fatal(err)
	}

	acquired := make(chan *os.File, 1)
	errs := make(chan error, 1)
	go func() {
		second, lockErr := acquirePBInstanceLock(dir)
		if lockErr != nil {
			errs <- lockErr
			return
		}
		acquired <- second
	}()

	select {
	case second := <-acquired:
		releasePBInstanceLock(second)
		releasePBInstanceLock(first)
		t.Fatal("同一项目的第二个启动锁不应在第一个释放前获得")
	case lockErr := <-errs:
		releasePBInstanceLock(first)
		t.Fatal(lockErr)
	case <-time.After(100 * time.Millisecond):
	}

	releasePBInstanceLock(first)
	select {
	case second := <-acquired:
		releasePBInstanceLock(second)
	case lockErr := <-errs:
		t.Fatal(lockErr)
	case <-time.After(time.Second):
		t.Fatal("第一个锁释放后，第二个启动锁仍未获得")
	}
}

func TestPBRegistryLockSerializesRegistration(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	first, err := acquirePBRegistryLock()
	if err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		done <- pbRegisterProject("/tmp/project-b")
	}()
	select {
	case err := <-done:
		releasePBRegistryLock(first)
		t.Fatalf("registration should wait for registry lock, got %v", err)
	case <-time.After(100 * time.Millisecond):
	}

	releasePBRegistryLock(first)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("registration did not continue after registry lock release")
	}
	projects, err := pbRegisteredProjects()
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 1 || projects[0] != "/tmp/project-b" {
		t.Fatalf("registered projects = %v", projects)
	}
}

func TestPBListKeepsRegisteredProjectBeforeInstanceStateExists(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	project := t.TempDir()
	if err := os.MkdirAll(pbStateDir(project), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := pbRegisterProject(project); err != nil {
		t.Fatal(err)
	}

	cmd := newPbListCmd()
	if err := cmd.RunE(cmd, nil); err != nil {
		t.Fatal(err)
	}
	projects, err := pbRegisteredProjects()
	if err != nil {
		t.Fatal(err)
	}
	if len(projects) != 1 || projects[0] != project {
		t.Fatalf("startup-in-progress project was pruned: %v", projects)
	}
}

func TestStopPBInstanceWaitsForProcessExit(t *testing.T) {
	dir := t.TempDir()
	port, err := freeTCPPort()
	if err != nil {
		t.Fatal(err)
	}
	cmd := startFakePBProcess(t, dir, port)
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	inst := &pbInstanceState{Port: port, PID: cmd.Process.Pid}
	if err := writePBInstance(dir, inst); err != nil {
		t.Fatal(err)
	}
	if !pbProcIsOurs(inst.PID, inst.Port, dir) {
		t.Fatal("fake PocketBase process should satisfy ownership check")
	}

	stopped, err := stopPBInstance(dir)
	if err != nil || !stopped {
		t.Fatalf("stopPBInstance = %v, %v", stopped, err)
	}
	if pidAlive(inst.PID) && pbProcIsOurs(inst.PID, inst.Port, dir) {
		t.Fatal("stop returned before the owned process exited")
	}
	if _, err := readPBInstance(dir); !os.IsNotExist(err) {
		t.Fatalf("instance state should be removed only after exit, got %v", err)
	}
}

func TestStartPBInstanceRejectsReuseWithInvalidCredentials(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", t.TempDir())
	port, err := freeTCPPort()
	if err != nil {
		t.Fatal(err)
	}
	cmd := startFakePBProcess(t, dir, port)
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePBInstance(dir, &pbInstanceState{Port: port, PID: cmd.Process.Pid}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pbStateDir(dir), "superuser.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	inst, creds, fresh, err := startPBInstance(dir, 0)
	if err == nil || !strings.Contains(err.Error(), "管理员凭据缺失或损坏") {
		t.Fatalf("startPBInstance should reject missing reused creds, got %v", err)
	}
	if inst != nil || creds != nil || fresh {
		t.Fatalf("unexpected reuse result: inst=%+v creds=%+v fresh=%v", inst, creds, fresh)
	}
	if !pbProcIsOurs(cmd.Process.Pid, port, dir) {
		t.Fatal("failed reuse must not terminate the already-running instance")
	}
}

func TestStartPBInstanceAuthenticatesStoredCredentialsBeforeReuse(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "stale credentials", http.StatusUnauthorized)
	}))
	defer server.Close()
	port := server.Listener.Addr().(*net.TCPAddr).Port

	dir := t.TempDir()
	t.Setenv("HOME", t.TempDir())
	cmd := startFakePBProcess(t, dir, port)
	if err := os.MkdirAll(pbStateDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePBInstance(dir, &pbInstanceState{Port: port, PID: cmd.Process.Pid}); err != nil {
		t.Fatal(err)
	}
	if err := writePBSuperuser(dir, &pbSuperuserCreds{
		Identity: "admin@example.com",
		Password: "stale-password",
	}); err != nil {
		t.Fatal(err)
	}

	inst, creds, fresh, err := startPBInstance(dir, 0)
	if err == nil || !strings.Contains(err.Error(), "已存管理员凭据无法登录") {
		t.Fatalf("startPBInstance should reject stale credentials, got %v", err)
	}
	if inst != nil || creds != nil || fresh {
		t.Fatalf("unexpected reuse result: inst=%+v creds=%+v fresh=%v", inst, creds, fresh)
	}
	if !pbProcIsOurs(cmd.Process.Pid, port, dir) {
		t.Fatal("credential validation failure must not terminate the running instance")
	}
}

func TestStartPBInstanceFailsWhenGitignoreSafeguardCannotBeWritten(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", t.TempDir())
	if err := os.Mkdir(filepath.Join(dir, ".gitignore"), 0o755); err != nil {
		t.Fatal(err)
	}

	inst, creds, fresh, err := startPBInstance(dir, 0)
	if err == nil || !strings.Contains(err.Error(), "写入 .gitignore 安全规则失败") {
		t.Fatalf("start should fail when .gitignore safeguard cannot be written, got %v", err)
	}
	if inst != nil || creds != nil || fresh {
		t.Fatalf("unexpected start result: inst=%+v creds=%+v fresh=%v", inst, creds, fresh)
	}
	if _, err := os.Stat(filepath.Join(dir, "pb_data", "data.db")); !os.IsNotExist(err) {
		t.Fatalf("startup must stop before creating database content, got %v", err)
	}
}

func TestStopAllPBInstancesReportsFailures(t *testing.T) {
	badProject := t.TempDir()
	if err := os.WriteFile(filepath.Join(badProject, pbStateDirName), []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}

	stopped, failures := stopAllPBInstances([]string{badProject})
	if len(stopped) != 0 {
		t.Fatalf("unexpected stopped projects: %v", stopped)
	}
	if len(failures) != 1 || failures[0].Project != badProject {
		t.Fatalf("stop failures = %+v, want project %s", failures, badProject)
	}
}
