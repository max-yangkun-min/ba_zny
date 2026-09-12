//go:build windows

package daemon

import (
	"fmt"
	"os/exec"
	"strconv"
	"syscall"
)

const (
	createSuspended       = 0x00000004
	createNewProcessGroup = 0x00000200
	processSetQuota       = 0x0100
	processSuspendResume  = 0x0800
	processTerminate      = 0x0001
)

var (
	kernel32               = syscall.NewLazyDLL("kernel32.dll")
	ntdll                  = syscall.NewLazyDLL("ntdll.dll")
	procCreateJobObjectW   = kernel32.NewProc("CreateJobObjectW")
	procOpenProcess        = kernel32.NewProc("OpenProcess")
	procAssignProcessToJob = kernel32.NewProc("AssignProcessToJobObject")
	procTerminateJobObject = kernel32.NewProc("TerminateJobObject")
	procCloseHandle        = kernel32.NewProc("CloseHandle")
	procNtResumeProcess    = ntdll.NewProc("NtResumeProcess")
)

type processGroupHandle struct {
	job syscall.Handle
}

func configureCommandProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: createNewProcessGroup | createSuspended,
		// daemon 自己没有控制台（DETACHED_PROCESS 启动），子进程若不安上
		// 这个标志，系统会给它新分配一个控制台窗口，用户桌面上就闪一下。
		//
		// 所有被跟踪的进程都从这里过（execute_command 的 shell 命令、native
		// provider 会话、执行 argv 的路径），所以标志统一加在这一处。不要在
		// 调用点用 hideConsole 设：这个函数是整个重写 SysProcAttr 的，会把
		// 调用点设好的值（包括 HideWindow）抹掉。
		HideWindow: true,
	}
}

func retainCommandProcessGroup(cmd *exec.Cmd) processGroupHandle {
	if cmd.Process == nil {
		return processGroupHandle{}
	}
	job, _, _ := procCreateJobObjectW.Call(0, 0)
	if job == 0 {
		return processGroupHandle{}
	}
	process, _, _ := procOpenProcess.Call(
		processSetQuota|processTerminate,
		0,
		uintptr(cmd.Process.Pid),
	)
	if process == 0 {
		_, _, _ = procCloseHandle.Call(job)
		return processGroupHandle{}
	}
	assigned, _, _ := procAssignProcessToJob.Call(job, process)
	_, _, _ = procCloseHandle.Call(process)
	if assigned == 0 {
		_, _, _ = procCloseHandle.Call(job)
		return processGroupHandle{}
	}
	return processGroupHandle{job: syscall.Handle(job)}
}

func resumeCommandProcess(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	process, _, callErr := procOpenProcess.Call(
		processSuspendResume,
		0,
		uintptr(cmd.Process.Pid),
	)
	if process == 0 {
		return fmt.Errorf("OpenProcess(PROCESS_SUSPEND_RESUME): %w", callErr)
	}
	defer func() {
		_, _, _ = procCloseHandle.Call(process)
	}()
	status, _, callErr := procNtResumeProcess.Call(process)
	if status != 0 {
		return fmt.Errorf("NtResumeProcess status 0x%08x: %w", uint32(status), callErr)
	}
	return nil
}

func signalCommandProcessGroup(
	cmd *exec.Cmd,
	group processGroupHandle,
	force bool,
) error {
	if cmd.Process == nil {
		return nil
	}
	if force && group.job != 0 {
		ok, _, callErr := procTerminateJobObject.Call(uintptr(group.job), 1)
		if ok == 0 {
			return fmt.Errorf("TerminateJobObject: %w", callErr)
		}
		return nil
	}
	args := []string{"/PID", strconv.Itoa(cmd.Process.Pid), "/T"}
	if force {
		args = append(args, "/F")
	}
	return hideConsole(exec.Command("taskkill", args...)).Run()
}

func closeCommandProcessGroup(group processGroupHandle) {
	if group.job != 0 {
		_, _, _ = procCloseHandle.Call(uintptr(group.job))
	}
}
