//go:build windows

package cmd

import "os/exec"

func setProcessGroup(proc *exec.Cmd) {}

func killProcessGroup(proc *exec.Cmd) {
	if proc.Process != nil {
		_ = proc.Process.Kill()
	}
}
