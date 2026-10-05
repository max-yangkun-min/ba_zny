//go:build linux

package pluginhost

import (
	"golang.org/x/sys/unix"
	"os"
	"os/exec"
	"strconv"
	"syscall"
)

func StartProcess(uid uint32, cwd, command string, args, env []string) (*exec.Cmd, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	childArgs := append([]string{"--child", cwd, command}, args...)
	cmd := exec.Command(self, childArgs...)
	cmd.Dir = "/"
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL, Credential: &syscall.Credential{Uid: uid, Gid: uid, Groups: []uint32{}}}
	err = cmd.Start()
	return cmd, err
}
func Child(cwd, command string, args []string) error {
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return err
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	data := [2]unix.CapUserData{}
	if err := unix.Capset(&header, &data[0]); err != nil {
		return err
	}
	for resource, limit := range map[int]uint64{unix.RLIMIT_NOFILE: 4096, unix.RLIMIT_NPROC: 512, unix.RLIMIT_CORE: 0} {
		if err := unix.Setrlimit(resource, &unix.Rlimit{Cur: limit, Max: limit}); err != nil {
			return err
		}
	}
	// These paths are plugin-controlled; create them only after dropping privileges.
	for _, dir := range []string{os.Getenv("HOME"), os.Getenv("TMPDIR")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(cwd, 0700); err != nil {
		return err
	}
	if err := os.Chdir(cwd); err != nil {
		return err
	}
	path, err := exec.LookPath(command)
	if err != nil {
		return err
	}
	return syscall.Exec(path, append([]string{command}, args...), os.Environ())
}
func StopProcess(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
	}
}
func KillProcess(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}
func UIDString(uid uint32) string { return strconv.FormatUint(uint64(uid), 10) }
