package daemon

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)


const (
	handoverTimeout = 45 * time.Second
	handoverPoll    = 300 * time.Millisecond
)

// UpgradeResult 说明这次升级发生了什么。
type UpgradeResult struct {
	OldVersion string
	NewVersion string
	NewPID     int
}

func prepareUpgrade(cfg ClientConfig, expectedChecksum string) (string, string, error) {
	exe := currentExecutable()
	if exe == "" {
		return "", "", fmt.Errorf("解析不出当前二进制路径")
	}
	base, err := httpBaseURL(cfg.Backend)
	if err != nil {
		return "", "", err
	}

	staged := fmt.Sprintf("%s%s.%d", exe, partialSuffix, os.Getpid())
	if err := downloadTo(base+DownloadPath(), staged); err != nil {
		os.Remove(staged)
		return "", "", err
	}

	sum, err := fileChecksum(staged)
	if err != nil {
		os.Remove(staged)
		return "", "", fmt.Errorf("校验新二进制失败：%w", err)
	}
	if expectedChecksum != "" && sum != expectedChecksum {
		os.Remove(staged)
		return "", "", fmt.Errorf(
			"新二进制校验和不匹配（期望 %s，实到 %s），已放弃升级",
			shortSum(expectedChecksum), shortSum(sum))
	}
	if sum == currentChecksum(exe) {
		os.Remove(staged)
		return "", "", fmt.Errorf("服务端提供的二进制和当前运行的是同一个，无需升级")
	}
	if err := os.Chmod(staged, 0o755); err != nil {
		os.Remove(staged)
		return "", "", fmt.Errorf("设置可执行权限失败：%w", err)
	}

	version, err := probeStagedBinary(staged)
	if err != nil {
		os.Remove(staged)
		return "", "", fmt.Errorf("新二进制无法执行，已放弃升级：%w", err)
	}
	return staged, version, nil
}

type handoverFailure struct {
	cause        error
	rollbackSafe bool
}

func (e *handoverFailure) Error() string { return e.cause.Error() }
func (e *handoverFailure) Unwrap() error { return e.cause }

func finishHandover(cfg ClientConfig, staged string) error {
	exe := currentExecutable()
	if exe == "" {
		return &handoverFailure{fmt.Errorf("解析不出当前二进制路径"), true}
	}

	backup := fmt.Sprintf("%s%s.%d", exe, backupSuffix, os.Getpid())
	if err := swapWithBackup(staged, exe, backup); err != nil {
		return &handoverFailure{err, true}
	}

	successor, err := spawnSuccessor(cfg, exe)
	if err != nil {
		restoreBackup(backup, exe)
		return &handoverFailure{fmt.Errorf("拉起新版本失败，已还原：%w", err), true}
	}
	exited := make(chan struct{})
	go func() { _ = successor.Wait(); close(exited) }()
	if err := waitForSuccessorWithTimeout(cfg, successor.Process.Pid, handoverTimeout, exited); err != nil {
		if !stopHandoverSuccessor(successor, exited) {
			return &handoverFailure{fmt.Errorf("新进程退出尚未确认，旧进程保持暂停：%w", err), false}
		}
		restoreBackup(backup, exe)
		reclaimRecord(cfg)
		return &handoverFailure{fmt.Errorf("新版本没能连上，已确认退出并还原：%w", err), true}
	}
	os.Remove(backup)
	return nil
}

func reclaimRecord(cfg ClientConfig) {
	record := ClientStatus{
		Path:      daemonPIDPath(cfg),
		Backend:   cfg.Backend,
		Key:       cfg.Key,
		MachineID: cfg.MachineID,
		Workspace: cfg.Workspace,
	}
	if err := writeRecordAt(record.Path, os.Getpid(), record); err != nil {
		fmt.Fprintf(os.Stderr, "reclaim daemon record failed: %v\n", err)
		return
	}
	markLinkState(cfg, StateRunning)
}

func probeStagedBinary(staged string) (string, error) {
	cmd := hideConsole(exec.Command(staged, "version"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%v: %s", err, trimOutput(out))
	}
	return trimOutput(out), nil
}

func trimOutput(out []byte) string {
	text := string(out)
	if len(text) > 200 {
		text = text[:200]
	}
	for len(text) > 0 && (text[len(text)-1] == '\n' || text[len(text)-1] == '\r') {
		text = text[:len(text)-1]
	}
	return text
}

func spawnSuccessor(cfg ClientConfig, exe string) (*exec.Cmd, error) {
	logPath := daemonLogPath(cfg)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return nil, err
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	defer logFile.Close()

	args := []string{"daemon", "connect", "--backend", cfg.Backend, "--key", cfg.Key}
	if cfg.Workspace != "" {
		args = append(args, "--workspace", cfg.Workspace)
	}
	cmd := exec.Command(exe, args...)
	cmd.Env = append(os.Environ(),
		daemonChildEnv+"=1",
		daemonHandoverEnv+"=1",
		daemonMachineIDEnv+"="+cfg.MachineID,
	)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	configureDetachedProcess(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return cmd, nil
}

func waitForSuccessorWithTimeout(cfg ClientConfig, pid int, timeout time.Duration, exitSignals ...<-chan struct{}) error {
	path := daemonPIDPath(cfg)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if len(exitSignals) != 0 {
			select {
			case <-exitSignals[0]:
				return fmt.Errorf("新版本进程已退出")
			default:
			}
		}
		if !processAlive(pid) {
			return fmt.Errorf("新版本进程已退出，见日志 %s", daemonLogPath(cfg))
		}
		if info, ok := readPIDInfo(path); ok && info.PID == pid && info.Linked == StateRunning {
			return nil
		}
		time.Sleep(handoverPoll)
	}
	return fmt.Errorf("等待 %s 仍未连上后端", timeout)
}

func swapWithBackup(staged, target, backup string) error {
	if err := os.Rename(target, backup); err != nil {
		return fmt.Errorf("备份原二进制失败：%w", err)
	}
	if err := os.Rename(staged, target); err != nil {
		restoreBackup(backup, target)
		return fmt.Errorf("替换二进制失败：%w", err)
	}
	return nil
}

func restoreBackup(backup, target string) {
	if _, err := os.Stat(backup); err != nil {
		return
	}
	_ = os.Remove(target)
	_ = os.Rename(backup, target)
}

func stopHandoverSuccessor(command *exec.Cmd, exited <-chan struct{}) bool {
	select {
	case <-exited:
		return true
	default:
	}
	_ = command.Process.Signal(syscall.SIGTERM)
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	select {
	case <-exited:
		return true
	case <-timer.C:
	}
	_ = command.Process.Kill()
	timer.Reset(5 * time.Second)
	select {
	case <-exited:
		return true
	case <-timer.C:
		return false
	}
}
