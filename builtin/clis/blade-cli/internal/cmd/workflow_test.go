package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestRunWorkflowShellPassesEnvVerbatim(t *testing.T) {
	res := runWorkflowShell(workflowShRequest{
		Command: `printf '%s' "$BLADE_STEP_x"`,
		Env:     map[string]string{"BLADE_STEP_x": "a  b $(echo PWNED) `id` ; rm *"},
		Timeout: 5,
	})
	if res.ExitCode != 0 || res.TimedOut {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.Stdout != "a  b $(echo PWNED) `id` ; rm *" {
		t.Fatalf("value was re-parsed by shell: %q", res.Stdout)
	}
}

func TestRunWorkflowShellExitCodeAndStderr(t *testing.T) {
	res := runWorkflowShell(workflowShRequest{Command: "echo out; echo err >&2; exit 3", Timeout: 5})
	if res.ExitCode != 3 || strings.TrimSpace(res.Stdout) != "out" || strings.TrimSpace(res.Stderr) != "err" {
		t.Fatalf("unexpected result: %+v", res)
	}
}

func TestRunWorkflowShellTimeoutKillsProcessGroup(t *testing.T) {
	start := time.Now()
	res := runWorkflowShell(workflowShRequest{Command: "sleep 30 & sleep 30; echo late", Timeout: 0.3})
	if !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected timeout, got %+v", res)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("timeout did not kill the process group promptly")
	}
}

func TestRunWorkflowShellCapsOutput(t *testing.T) {
	res := runWorkflowShell(workflowShRequest{Command: "head -c 300000 /dev/zero | tr '\\0' x", Timeout: 5})
	if len(res.Stdout) != workflowShOutputCap || !res.StdoutTruncated {
		t.Fatalf("expected capped output, got len=%d truncated=%v", len(res.Stdout), res.StdoutTruncated)
	}
}

func TestGroupReaperKillsSurvivorsOnParentDeath(t *testing.T) {
	// 模拟 CLI 被 SIGKILL:起一个自成一组、带后台子孙的 shell,给看门狗的写端
	// 直接 EOF(不发 disarm 的 "done" 行,等价于持有写端的 CLI 死亡),整组必须被补刀。
	// 无法真杀本测试进程,故用与 armGroupReaper 相同的脚本+管道直接驱动 EOF 路径。
	proc := exec.Command("/bin/sh", "-c", "sleep 30 & sleep 30")
	setProcessGroup(proc)
	if err := proc.Start(); err != nil {
		t.Fatal(err)
	}
	// Start() 返回时子进程可能还没执行完 setpgid;等组可探测再触发 EOF,
	// 否则看门狗的 kill 撞 ESRCH 空放(生产无此竞态:看门狗只在 CLI 死亡时才触发)。
	for i := 0; i < 200; i++ {
		if syscall.Kill(-proc.Process.Pid, 0) == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("if ! read -r line; then kill -9 -- -%d 2>/dev/null; fi", proc.Process.Pid)
	reaper := exec.Command("/bin/sh", "-c", script)
	reaper.Stdin = r
	if err := reaper.Start(); err != nil {
		t.Fatal(err)
	}
	_ = r.Close()
	_ = w.Close() // EOF,无 done 行 → 补刀整组
	_ = reaper.Wait()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(-proc.Process.Pid, 0); err != nil {
			_ = proc.Wait()
			return // 整组已死
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("process group survived reaper EOF")
}
