package daemon

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// 交接式升级：新版本先连上，再让老版本退出。
//
// 这个顺序的价值不在"无缝"，而在**老进程一直是编排者**——换文件、拉新进程、
// 等它连上、失败时撤销，全都由还活着的老进程做。所以回滚几乎是免费的：
// 出问题就把 .old 改回去，自己继续顶着。
//
// 它救不了正在跑的活：执行中的命令是老进程的子进程，老进程一退照样死。
// 忙碌门禁仍然必要。
//
// 服务端不用改：两个连接并存时 register 会原子替换，unregister 有 conn_id 守卫，
// 老连接随后断开不会误删新的。

const (
	// 等新进程连上的时限。连不上就判定失败并撤销。
	handoverTimeout = 45 * time.Second
	handoverPoll    = 300 * time.Millisecond
)

// UpgradeResult 说明这次升级发生了什么。
type UpgradeResult struct {
	OldVersion string
	NewVersion string
	NewPID     int
}

// PerformHandoverUpgrade 由**正在运行的老进程**调用，完成整个升级。
//
// 顺序刻意如此：先确认新二进制能执行，再换文件，再拉起来等它连上；
// 任何一步失败都把二进制换回去，自己继续跑。
func PerformHandoverUpgrade(cfg ClientConfig, expectedChecksum string) (UpgradeResult, error) {
	var result UpgradeResult
	exe := currentExecutable()
	if exe == "" {
		return result, fmt.Errorf("解析不出当前二进制路径")
	}
	result.OldVersion = VersionLabel(Version, Commit)

	staged := exe + partialSuffix
	base, err := httpBaseURL(cfg.Backend)
	if err != nil {
		return result, err
	}
	if err := downloadTo(base+DownloadPath(), staged); err != nil {
		os.Remove(staged)
		return result, err
	}
	defer os.Remove(staged)

	sum, err := fileChecksum(staged)
	if err != nil {
		return result, fmt.Errorf("校验新二进制失败：%w", err)
	}
	if expectedChecksum != "" && sum != expectedChecksum {
		return result, fmt.Errorf(
			"新二进制校验和不匹配（期望 %s，实到 %s），已放弃升级",
			shortSum(expectedChecksum), shortSum(sum))
	}
	if sum == currentChecksum(exe) {
		return result, fmt.Errorf("服务端提供的二进制和当前运行的是同一个，无需升级")
	}
	if err := os.Chmod(staged, 0o755); err != nil {
		return result, fmt.Errorf("设置可执行权限失败：%w", err)
	}

	// 换之前先确认它跑得起来。这一步很便宜，能挡掉"下载完整但根本不能执行"
	// （架构不对、缺依赖、文件被截断成合法但无用的内容）。
	version, err := probeStagedBinary(staged)
	if err != nil {
		return result, fmt.Errorf("新二进制无法执行，已放弃升级：%w", err)
	}
	result.NewVersion = version

	backup := exe + backupSuffix
	os.Remove(backup)
	if err := swapWithBackup(staged, exe, backup); err != nil {
		return result, err
	}

	// 从这里开始，失败都要把二进制换回去——我们还活着，撤销得起。
	pid, err := spawnSuccessor(cfg, exe)
	if err != nil {
		restoreBackup(backup, exe)
		return result, fmt.Errorf("拉起新版本失败，已还原：%w", err)
	}
	if err := waitForSuccessor(cfg, pid); err != nil {
		// 新的没连上：先把它收掉，再把二进制换回去，自己继续顶着。
		terminateProcess(pid)
		restoreBackup(backup, exe)
		return result, fmt.Errorf("新版本没能连上，已还原并继续使用原版本：%w", err)
	}
	result.NewPID = pid
	os.Remove(backup)
	return result, nil
}

// probeStagedBinary 跑一次新二进制的 version，确认它至少能执行。
func probeStagedBinary(staged string) (string, error) {
	cmd := exec.Command(staged, "version")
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

// spawnSuccessor 拉起接班进程。用刚换上的二进制，并标记交接模式，
// 免得它按单例逻辑把我们杀掉。
func spawnSuccessor(cfg ClientConfig, exe string) (int, error) {
	logPath := daemonLogPath(cfg)
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		return 0, err
	}
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return 0, err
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
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	return cmd.Process.Pid, nil
}

// waitForSuccessor 等接班进程真的连上后端。
//
// 判据是它自己写进 pid 文件的连接状态——不是"进程还活着"：起来了但连不上后端
// 的新版本，和没起来一样糟。
func waitForSuccessor(cfg ClientConfig, pid int) error {
	return waitForSuccessorWithTimeout(cfg, pid, handoverTimeout)
}

// waitForSuccessorWithTimeout 把时限提出来，测试不必等 45 秒。
func waitForSuccessorWithTimeout(cfg ClientConfig, pid int, timeout time.Duration) error {
	path := daemonPIDPath(cfg)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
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
