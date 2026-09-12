package daemon

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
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

// prepareUpgrade 做完所有可能失败的准备：下载、校验、确认新二进制能执行。
//
// 单独成段是因为**应答必须在交接之前发出去**（见 applyUpgrade 的说明）。一旦
// 进入交接阶段就没有可靠渠道报告失败了，所以能失败的事都要在这之前做完。
//
// 返回暂存文件路径和新版本号；调用方负责最终删除暂存文件。
func prepareUpgrade(cfg ClientConfig, expectedChecksum string) (string, string, error) {
	exe := currentExecutable()
	if exe == "" {
		return "", "", fmt.Errorf("解析不出当前二进制路径")
	}
	base, err := httpBaseURL(cfg.Backend)
	if err != nil {
		return "", "", err
	}

	// 暂存文件名带上进程号和时间：同目录下可能已经有用户自己的同名文件，
	// 固定名字会把它覆盖掉。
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

	// 换之前先确认它跑得起来。这一步很便宜，能挡掉"下载完整但根本不能执行"
	// （架构不对、缺依赖、文件被截断成合法但无用的内容）。
	version, err := probeStagedBinary(staged)
	if err != nil {
		os.Remove(staged)
		return "", "", fmt.Errorf("新二进制无法执行，已放弃升级：%w", err)
	}
	return staged, version, nil
}

// finishHandover 换文件、拉起接班进程、等它连上。
//
// 每一步失败都把二进制换回去，让当前进程继续顶着——老进程全程还活着，
// 所以撤销得起。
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

	// 备份名同样带唯一后缀：用户可能自己留了一个 <exe>.old，不能删人家的。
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
		// 新的没连上：先把它收掉，再把二进制换回去，自己继续顶着。
		if !stopHandoverSuccessor(successor, exited) {
			return &handoverFailure{fmt.Errorf("新进程退出尚未确认，旧进程保持暂停：%w", err), false}
		}
		restoreBackup(backup, exe)
		// 接班进程已经把 pid 文件改写成它自己了，收掉它之后要把归属写回来，
		// 否则我们还在服务、却从 daemon list 里消失，也没法被 restart/kill。
		reclaimRecord(cfg)
		return &handoverFailure{fmt.Errorf("新版本没能连上，已确认退出并还原：%w", err), true}
	}
	os.Remove(backup)
	return nil
}

// reclaimRecord 把 pid 记录改回当前进程。
//
// 交接失败回滚时用：接班进程启动时会把记录改成它的 PID，我们收掉它之后，
// 记录要么指向一个已经死掉的 PID、要么被它退出时删掉了。不写回来的话，
// 这个还在正常服务的 daemon 会从 daemon list 里消失。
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
	// 我们本来就是连着的，别让状态停在 connecting。
	markLinkState(cfg, StateRunning)
}

// probeStagedBinary 跑一次新二进制的 version，确认它至少能执行。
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

// spawnSuccessor 拉起接班进程。用刚换上的二进制，并标记交接模式，
// 免得它按单例逻辑把我们杀掉。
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

// waitForSuccessor 等接班进程真的连上后端。
//
// 判据是它自己写进 pid 文件的连接状态——不是"进程还活着"：起来了但连不上后端
// 的新版本，和没起来一样糟。
func waitForSuccessor(cfg ClientConfig, pid int) error {
	return waitForSuccessorWithTimeout(cfg, pid, handoverTimeout)
}

// waitForSuccessorWithTimeout 把时限提出来，测试不必等 45 秒。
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

// Keep the actual child Process handle and observe Wait; a timeout/PID guess is
// not proof that the successor stopped or that old admission can safely resume.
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
