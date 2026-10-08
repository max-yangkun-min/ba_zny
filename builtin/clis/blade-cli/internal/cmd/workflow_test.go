package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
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

func TestRunWorkflowShellReturnsPromptlyWithBackgroundChild(t *testing.T) {
	// `cmd &` 的后台子孙握着继承的管道写端:shell 退出必须立即判定完成并整组清场,
	// 不能等管道 EOF 把一步拖满 timeout 再误报 124
	start := time.Now()
	res := runWorkflowShell(workflowShRequest{Command: "echo out; sleep 30 &", Timeout: 10})
	if res.TimedOut || res.ExitCode != 0 || strings.TrimSpace(res.Stdout) != "out" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("step blocked on background descendant's inherited pipe")
	}
}

func TestRunWorkflowShellCapsOutput(t *testing.T) {
	res := runWorkflowShell(workflowShRequest{Command: "head -c 300000 /dev/zero | tr '\\0' x", Timeout: 5})
	if len(res.Stdout) != workflowShOutputCap || !res.StdoutTruncated {
		t.Fatalf("expected capped output, got len=%d truncated=%v", len(res.Stdout), res.StdoutTruncated)
	}
}

func TestGroupReaperKillsSurvivorsOnParentDeath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("process-group reaper test requires POSIX process groups")
	}
	// 模拟 CLI 被 SIGKILL:起一个自成一组、带后台子孙的 shell,给看门狗的写端
	// 直接 EOF(不发 disarm 的 "done" 行,等价于持有写端的 CLI 死亡),整组必须被补刀。
	// 无法真杀本测试进程,故用与 armGroupReaper 相同的脚本+管道直接驱动 EOF 路径。
	// 全组(含后台子孙)持有 lifeW;组里最后一个进程死掉的瞬间读端 EOF——这是
	// 唯一与僵尸回收语义无关的死亡探针(Linux 上 kill(-pgid,0) 对只剩僵尸的组
	// 仍返回成功,按组探活在 CI 上必然误判)。
	lifeR, lifeW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	proc := exec.Command("/bin/sh", "-c", "sleep 30 & sleep 30")
	proc.Stdout = lifeW
	setProcessGroup(proc)
	if err := proc.Start(); err != nil {
		t.Fatal(err)
	}
	_ = lifeW.Close() // 只留组内子孙持有写端
	go func() { _ = proc.Wait() }()
	// Start() 返回时子进程可能还没执行完 setpgid;等组可探测再触发 EOF,
	// 否则看门狗的 kill 撞 ESRCH 空放(生产无此竞态:看门狗只在 CLI 死亡时才触发)。
	for i := 0; i < 200; i++ {
		if processGroupAliveForTest(proc.Process.Pid) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("if ! read -r line; then kill -9 -%d 2>/dev/null; fi", proc.Process.Pid)
	reaper := exec.Command("/bin/sh", "-c", script)
	reaper.Stdin = r
	if err := reaper.Start(); err != nil {
		t.Fatal(err)
	}
	_ = r.Close()
	_ = w.Close() // EOF,无 done 行 → 补刀整组
	_ = reaper.Wait()

	_ = lifeR.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 1)
	if _, err := lifeR.Read(buf); err == nil || strings.Contains(err.Error(), "deadline") {
		t.Fatalf("process group survived reaper EOF: read err=%v", err)
	}
	// err == io.EOF:组里最后一个持有写端的进程已死
}
