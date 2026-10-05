//go:build !linux

package pluginhost

import (
	"errors"
	"os/exec"
	"strconv"
)

func StartProcess(uint32, string, string, []string, []string) (*exec.Cmd, error) {
	return nil, errors.New("Plugin Host 需要 Linux 容器")
}
func Child(string, string, []string) error { return errors.New("Plugin Host 需要 Linux 容器") }
func StopProcess(*exec.Cmd)                {}
func KillProcess(*exec.Cmd)                {}
func UIDString(uid uint32) string          { return strconv.FormatUint(uint64(uid), 10) }
