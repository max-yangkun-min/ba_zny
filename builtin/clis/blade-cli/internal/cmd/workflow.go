package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/spf13/cobra"
)

// blade workflow sh —— 工作流编译产物里 wf.sh() 的传输层。
// stdin 读 {"command","env","timeout"},在独立进程组里跑 /bin/sh -c,双通道各截尾 128 KiB,
// 超时/取消杀整个进程组。stdout 输出 JSON {stdout,stderr,exit_code,timed_out,...}。
// 步骤输出经 env 传值(BLADE_STEP_*),shell 不会再解析其内容。

const workflowShOutputCap = 128 * 1024

type workflowShRequest struct {
	Command string            `json:"command"`
	Env     map[string]string `json:"env"`
	Timeout float64           `json:"timeout"`
}

type workflowShResult struct {
	Stdout          string `json:"stdout"`
	Stderr          string `json:"stderr"`
	ExitCode        int    `json:"exit_code"`
	TimedOut        bool   `json:"timed_out"`
	StdoutTruncated bool   `json:"stdout_truncated"`
	StderrTruncated bool   `json:"stderr_truncated"`
}

// cappedBuffer 只保留前 cap 字节,后面继续 drain 丢弃(不撑内存)。
type cappedBuffer struct {
	buf       bytes.Buffer
	cap       int
	truncated bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if remaining := c.cap - c.buf.Len(); remaining > 0 {
		if len(p) > remaining {
			c.buf.Write(p[:remaining])
			c.truncated = true
		} else {
			c.buf.Write(p)
		}
	} else if len(p) > 0 {
		c.truncated = true
	}
	return len(p), nil
}

func newWorkflowCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "workflow",
		Short: "工作流运行时内部命令(由编译产物调用,不供智能体直接使用)",
	}
	c.AddCommand(newWorkflowShCmd())
	return c
}

func newWorkflowShCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "sh",
		Short: "执行一步 shell 命令:stdin 读 JSON 请求,stdout 写 JSON 结果",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			raw, err := io.ReadAll(os.Stdin)
			if err != nil {
				return fmt.Errorf("read request: %w", err)
			}
			var req workflowShRequest
			if err := json.Unmarshal(raw, &req); err != nil {
				return fmt.Errorf("invalid request json: %w", err)
			}
			if strings.TrimSpace(req.Command) == "" {
				return fmt.Errorf("command required")
			}
			if req.Timeout <= 0 {
				req.Timeout = 300
			}
			result := runWorkflowShell(req)
			enc := json.NewEncoder(cmd.OutOrStdout())
			return enc.Encode(result)
		},
	}
}

func runWorkflowShell(req workflowShRequest) workflowShResult {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(req.Timeout*float64(time.Second)))
	defer cancel()

	proc := exec.Command("/bin/sh", "-c", req.Command)
	proc.Env = os.Environ()
	for k, v := range req.Env {
		proc.Env = append(proc.Env, k+"="+v)
	}
	stdout := &cappedBuffer{cap: workflowShOutputCap}
	stderr := &cappedBuffer{cap: workflowShOutputCap}
	// 必须直传 fd 而不是给 Cmd 挂 io.Writer:后者让 Cmd.Wait 连管道拷贝协程一起等,
	// 后台子孙(`cmd &`)握着继承的管道写端,shell 早退了 Wait 也醒不来——正常一步
	// 会被拖满 timeout 再误报 124。自管拷贝协程,shell 退出先杀组,再收 IO。
	outR, outW, err := os.Pipe()
	if err != nil {
		return workflowShResult{Stderr: err.Error(), ExitCode: 127}
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		_ = outR.Close()
		_ = outW.Close()
		return workflowShResult{Stderr: err.Error(), ExitCode: 127}
	}
	proc.Stdout = outW
	proc.Stderr = errW
	proc.Stdin = nil
	setProcessGroup(proc)
	// cgroup v2 收容(Linux,机会主义):shell 必须**原子地**诞生在新组里
	// (clone3+CgroupFD)——先启动再迁移的话,shell 抢先 fork 的 setsid 子孙
	// 迁不进去,cgroup.kill 漏杀。建不了组回退纯进程组语义。
	attach, cgKill, cgDir, cgOK := armStepContainmentPre()
	if cgOK {
		attach(proc)
	}

	if err := proc.Start(); err != nil {
		if cgOK {
			// 内核不支持 CLONE_INTO_CGROUP 等:降级重试一次,不带收容
			cgKill()
			cgOK, cgDir = false, ""
			proc = exec.Command("/bin/sh", "-c", req.Command)
			proc.Env = os.Environ()
			for k, v := range req.Env {
				proc.Env = append(proc.Env, k+"="+v)
			}
			proc.Stdout = outW
			proc.Stderr = errW
			proc.Stdin = nil
			setProcessGroup(proc)
			err = proc.Start()
		}
		if err != nil {
			_ = outR.Close()
			_ = outW.Close()
			_ = errR.Close()
			_ = errW.Close()
			return workflowShResult{Stderr: err.Error(), ExitCode: 127}
		}
	}
	_ = outW.Close() // 写端只留给子进程组
	_ = errW.Close()
	var drain sync.WaitGroup
	drain.Add(2)
	go func() { defer drain.Done(); _, _ = io.Copy(stdout, outR); _ = outR.Close() }()
	go func() { defer drain.Done(); _, _ = io.Copy(stderr, errR); _ = errR.Close() }()
	// 看门狗兜底:CLI 自己被杀(含 SIGKILL,Pdeathsig 只打到直接子进程,组里的
	// 管道/后台子孙够不着)时,靠管道 EOF 触发整组补刀。正常/超时路径会先发
	// "done" 行,看门狗读到即安静退出,不会误杀复用了同 pgid 的新进程。
	disarm := armGroupReaper(proc.Process.Pid, cgDir)
	defer disarm()
	done := make(chan error, 1)
	go func() { done <- proc.Wait() }()

	result := workflowShResult{}
	select {
	case err := <-done:
		result.ExitCode = exitCodeOf(err)
		// 正常结束也整组清场:`cmd &` 留下的后台子孙不许在步骤"已完成"之后
		// 继续改工作区——disarm 会让看门狗放行,清场必须发生在它之前
		killProcessGroup(proc)
	case <-ctx.Done():
		killProcessGroup(proc)
		<-done
		result.TimedOut = true
		result.ExitCode = 124
	}
	if cgOK {
		cgKill() // cgroup.kill:连 setsid 逃逸的子孙一起清
	}
	// 组已死,管道通常立即 EOF;但 setsid(2) 逃逸出组的子孙杀不到(另一会话)
	// 且可能仍握着写端——有界等待,超时就关读端强制拷贝协程退出,步骤照常返回。
	// 逃逸进程无法在 CLI 层可移植地清理,由会话沙盒容器兜底(随会话销毁)。
	drained := make(chan struct{})
	go func() { drain.Wait(); close(drained) }()
	select {
	case <-drained:
	case <-time.After(2 * time.Second):
		_ = outR.Close()
		_ = errR.Close()
		<-drained
	}
	result.Stdout = stdout.buf.String()
	result.Stderr = stderr.buf.String()
	result.StdoutTruncated = stdout.truncated
	result.StderrTruncated = stderr.truncated
	return result
}

func exitCodeOf(err error) int {
	if err == nil {
		return 0
	}
	if ee, ok := err.(*exec.ExitError); ok {
		if status, ok := ee.Sys().(syscall.WaitStatus); ok {
			if status.Signaled() {
				return 128 + int(status.Signal())
			}
			return status.ExitStatus()
		}
		return 1
	}
	return 1
}
