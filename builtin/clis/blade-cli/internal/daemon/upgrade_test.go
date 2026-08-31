package daemon

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sha(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestUpgradeProbeReportsBusyWork(t *testing.T) {
	idle := UpgradeProbe{}
	if idle.Busy() || idle.BusyReason() != "" {
		t.Fatal("没活在跑时不该判为忙")
	}
	busy := UpgradeProbe{RunningCommands: 2, TerminalSessions: 1, NativeSessions: 3}
	if !busy.Busy() {
		t.Fatal("有活在跑必须判为忙")
	}
	reason := busy.BusyReason()
	for _, want := range []string{"2 条命令", "1 个终端", "3 个智能体", "中断"} {
		if !strings.Contains(reason, want) {
			t.Fatalf("说明里缺少 %q：%s", want, reason)
		}
	}
}

func TestUpgradeProbeBusyForEachKindAlone(t *testing.T) {
	for name, p := range map[string]UpgradeProbe{
		"命令":  {RunningCommands: 1},
		"终端":  {TerminalSessions: 1},
		"智能体": {NativeSessions: 1},
	} {
		if !p.Busy() {
			t.Fatalf("只有%s在跑时也该判为忙", name)
		}
	}
}

// 下载地址只由 daemon 自己拼：RPC 给完整 URL 的话，这条链路就成了
// "服务端能让 daemon 从任意地址下载并执行"。
func TestDownloadPathIsRelative(t *testing.T) {
	p := DownloadPath()
	if !strings.HasPrefix(p, "/api/daemon/download/") {
		t.Fatalf("got %q", p)
	}
	if strings.Contains(p, "://") {
		t.Fatal("必须是路径，不能是完整 URL")
	}
}

func upgradeFixture(t *testing.T, payload []byte) (string, *httptest.Server) {
	t.Helper()
	dir := t.TempDir()
	exe := filepath.Join(dir, "blade")
	if err := os.WriteFile(exe, []byte("OLD BINARY"), 0o755); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(payload)
	}))
	t.Cleanup(server.Close)
	return exe, server
}

// 直接测 swap + 校验这一段，绕开 os.Executable（测试进程的可执行文件不能动）。
func applyForTest(t *testing.T, exe, backend, expected string) error {
	t.Helper()
	base, err := httpBaseURL(backend)
	if err != nil {
		return err
	}
	staged := exe + partialSuffix
	if err := downloadTo(base+"/x", staged); err != nil {
		os.Remove(staged)
		return err
	}
	sum, err := fileChecksum(staged)
	if err != nil {
		return err
	}
	if expected != "" && sum != expected {
		os.Remove(staged)
		return fmt.Errorf("新二进制校验和不匹配（期望 %s，实到 %s），已放弃升级",
			shortSum(expected), shortSum(sum))
	}
	if err := os.Chmod(staged, 0o755); err != nil {
		return err
	}
	return swapBinary(staged, exe)
}

func TestUpgradeReplacesBinary(t *testing.T) {
	payload := []byte("NEW BINARY")
	exe, server := upgradeFixture(t, payload)
	if err := applyForTest(t, exe, server.URL, sha(payload)); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "NEW BINARY" {
		t.Fatalf("二进制没换成功：%q", got)
	}
	info, _ := os.Stat(exe)
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatal("换完必须仍然可执行")
	}
}

// 校验和不匹配时必须放弃，而且不能动原来的二进制——换上一个损坏的文件
// 会让这台机器彻底失去连接程序。
func TestUpgradeRefusesOnChecksumMismatch(t *testing.T) {
	exe, server := upgradeFixture(t, []byte("CORRUPTED"))
	err := applyForTest(t, exe, server.URL, sha([]byte("EXPECTED")))
	if err == nil {
		t.Fatal("校验和不匹配必须失败")
	}
	if !strings.Contains(err.Error(), "校验和") {
		t.Fatalf("错误信息要说清原因：%v", err)
	}
	got, _ := os.ReadFile(exe)
	if string(got) != "OLD BINARY" {
		t.Fatalf("失败时原二进制必须原封不动：%q", got)
	}
	if _, statErr := os.Stat(exe + partialSuffix); !os.IsNotExist(statErr) {
		t.Fatal("失败时不该留下临时文件")
	}
}

func TestUpgradeReportsDownloadFailure(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "blade")
	if err := os.WriteFile(exe, []byte("OLD BINARY"), 0o755); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(server.Close)

	if err := applyForTest(t, exe, server.URL, ""); err == nil {
		t.Fatal("下载失败必须报错")
	}
	got, _ := os.ReadFile(exe)
	if string(got) != "OLD BINARY" {
		t.Fatal("下载失败时原二进制必须原封不动")
	}
}

func TestPathWritable(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "blade")
	if err := os.WriteFile(exe, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !pathWritable(exe) {
		t.Fatal("临时目录里的文件应该可替换")
	}
	if pathWritable("/proc/definitely/not/writable/blade") {
		t.Fatal("不可写的位置必须判为不可写")
	}
	if pathWritable("") {
		t.Fatal("空路径必须判为不可写")
	}
	// 探测文件不能留下
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("探测留下了额外文件：%d", len(entries))
	}
}

func TestChecksumHelpers(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "a")
	if err := os.WriteFile(f, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := fileChecksum(f); err != nil || got != sha([]byte("hello")) {
		t.Fatalf("got %q err=%v", got, err)
	}
	if _, err := fileChecksum(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("读不到的文件必须报错")
	}
	if currentChecksum(filepath.Join(dir, "missing")) != "" {
		t.Fatal("读不到时返回空串")
	}
	if shortSum("abcdef0123456789") != "abcdef012345" {
		t.Fatalf("got %q", shortSum("abcdef0123456789"))
	}
	if shortSum("abc") != "abc" {
		t.Fatal("短的原样返回")
	}
}

// ---- 交接式升级 ----

func TestSwapWithBackupRestoresOnFailure(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "blade")
	backup := target + backupSuffix
	if err := os.WriteFile(target, []byte("OLD"), 0o755); err != nil {
		t.Fatal(err)
	}
	// staged 不存在，第二次 rename 必然失败
	if err := swapWithBackup(filepath.Join(dir, "missing"), target, backup); err == nil {
		t.Fatal("staged 不存在时必须失败")
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("失败后原二进制必须还在：%v", err)
	}
	if string(got) != "OLD" {
		t.Fatalf("原二进制被破坏了：%q", got)
	}
}

func TestRestoreBackupPutsTheOldBinaryBack(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "blade")
	backup := target + backupSuffix
	if err := os.WriteFile(target, []byte("NEW"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(backup, []byte("OLD"), 0o755); err != nil {
		t.Fatal(err)
	}
	restoreBackup(backup, target)
	got, _ := os.ReadFile(target)
	if string(got) != "OLD" {
		t.Fatalf("没还原成功：%q", got)
	}
	if _, err := os.Stat(backup); !os.IsNotExist(err) {
		t.Fatal("还原之后备份不该留着")
	}
}

func TestRestoreBackupIsANoopWithoutBackup(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "blade")
	if err := os.WriteFile(target, []byte("CURRENT"), 0o755); err != nil {
		t.Fatal(err)
	}
	restoreBackup(target+backupSuffix, target) // 没有备份
	got, _ := os.ReadFile(target)
	if string(got) != "CURRENT" {
		t.Fatalf("没有备份时不该动目标：%q", got)
	}
}

// 换之前先跑一次 version：能挡掉"下载完整但根本不能执行"。
func TestProbeStagedBinaryRejectsNonExecutable(t *testing.T) {
	dir := t.TempDir()
	broken := filepath.Join(dir, "broken")
	if err := os.WriteFile(broken, []byte("not a binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := probeStagedBinary(broken); err == nil {
		t.Fatal("不能执行的文件必须被拒绝")
	}
}

func TestProbeStagedBinaryAcceptsWorkingBinary(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "fake")
	if err := os.WriteFile(script,
		[]byte("#!/bin/sh\necho 'blade dev (commit abc123)'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	out, err := probeStagedBinary(script)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "blade dev") {
		t.Fatalf("应该拿到版本输出：%q", out)
	}
}

// 判据是"连上了"，不是"进程还活着"——起来了但连不上后端的新版本和没起来一样糟。
func TestWaitForSuccessorRequiresConnectedState(t *testing.T) {
	home := t.TempDir()
	cfg := ClientConfig{BladeHome: home, MachineID: "m1", Key: "dk_a"}
	writeTestPID(t, home, daemonPIDInfo{
		PID: os.Getpid(), MachineID: "m1", Key: "dk_a",
		Linked: StateConnecting, AliveAt: 1,
	})
	// 复刻真实文件名，让 daemonPIDPath 能找到
	if err := os.Rename(
		filepath.Join(home, "daemon-m1-k.pid"), daemonPIDPath(cfg)); err != nil {
		t.Fatal(err)
	}

	// 一直是 connecting，等到超时
	done := make(chan error, 1)
	go func() { done <- waitForSuccessorWithTimeout(cfg, os.Getpid(), 400*time.Millisecond) }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("只是 connecting 不该算交接成功")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("waitForSuccessor 没有在超时后返回")
	}
}

func TestWaitForSuccessorSucceedsWhenConnected(t *testing.T) {
	home := t.TempDir()
	cfg := ClientConfig{BladeHome: home, MachineID: "m1", Key: "dk_a"}
	info := daemonPIDInfo{
		PID: os.Getpid(), MachineID: "m1", Key: "dk_a",
		Linked: StateRunning, AliveAt: 1,
	}
	data, _ := json.Marshal(info)
	if err := os.WriteFile(daemonPIDPath(cfg), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := waitForSuccessorWithTimeout(cfg, os.Getpid(), 2*time.Second); err != nil {
		t.Fatal(err)
	}
}

// 交接之后记录已经被接班进程改写成它的 PID，老进程退出时不能删——
// 删掉的话那台电脑就再也管理不了了。
func TestReleaseIfOursKeepsTheSuccessorRecord(t *testing.T) {
	home := t.TempDir()
	cfg := ClientConfig{BladeHome: home, MachineID: "m1", Key: "dk_a"}
	successor := daemonPIDInfo{PID: os.Getpid() + 1, MachineID: "m1", Key: "dk_a"}
	data, _ := json.Marshal(successor)
	if err := os.WriteFile(daemonPIDPath(cfg), data, 0o600); err != nil {
		t.Fatal(err)
	}

	releaseIfOurs(cfg)

	if _, err := os.Stat(daemonPIDPath(cfg)); err != nil {
		t.Fatal("记录属于接班进程时不该被删掉")
	}
}

func TestReleaseIfOursClearsOurOwnRecord(t *testing.T) {
	home := t.TempDir()
	cfg := ClientConfig{BladeHome: home, MachineID: "m1", Key: "dk_a"}
	mine := daemonPIDInfo{PID: os.Getpid(), MachineID: "m1", Key: "dk_a"}
	data, _ := json.Marshal(mine)
	if err := os.WriteFile(daemonPIDPath(cfg), data, 0o600); err != nil {
		t.Fatal(err)
	}

	releaseIfOurs(cfg)

	if _, err := os.Stat(daemonPIDPath(cfg)); !os.IsNotExist(err) {
		t.Fatal("自己的记录应该清掉")
	}
}

func TestApplyUpgradeRefusesWhenBusy(t *testing.T) {
	dir := t.TempDir()
	srv := newClientServer(dir, dir)
	srv.clientCfg = ClientConfig{Backend: "http://x", Key: "dk_a"}
	srv.runningMu.Lock()
	srv.running = map[string]*runningExecution{"e1": {}}
	srv.runningMu.Unlock()

	_, err := srv.applyUpgrade(upgradeApplyParams{})
	if err == nil {
		t.Fatal("有命令在跑时必须拒绝")
	}
	if !strings.Contains(err.Error(), "中断") {
		t.Fatalf("要说清会打断什么：%v", err)
	}
}

func TestApplyUpgradeRefusesWithoutConnectConfig(t *testing.T) {
	dir := t.TempDir()
	srv := newClientServer(dir, dir)
	// 没有 clientCfg：不是通过 connect 起来的，没有 backend 可用
	if _, err := srv.applyUpgrade(upgradeApplyParams{Force: true}); err == nil {
		t.Fatal("没有连接配置时必须拒绝")
	}
}
