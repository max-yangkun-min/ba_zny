//go:build !linux

package cmd

import (
	"errors"
	"os"
	"os/exec"
)

var errPBInstanceUnsupported = errors.New("PocketBase 实例生命周期仅支持 Linux 沙盒")

func pidAlive(int) bool {
	return false
}

func pbProcIsOurs(int, int, string) bool {
	return false
}

func configurePBServeCommand(*exec.Cmd) {}

func acquirePBFileLock(*os.File) error {
	return errPBInstanceUnsupported
}

func releasePBFileLock(*os.File) {}

func signalPBProcess(int, bool) {}
