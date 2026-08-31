package daemon

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// daemon 的自我升级。
//
// 判断该不该升级**比的是二进制内容的 sha256，不是版本号**：dev 构建的版本号全是
// "dev"，比不出来；而语义化版本比较要处理 dev / rc / 回退各种情况。真正要回答的
// 问题是"你跑的这个二进制和服务端要发的那个是不是同一个"——这是相等判断。
//
// 代价要说清楚：哈希只能判断"不一样"，判断不了"更旧"。开发机上的 daemon 可能比
// 服务端还新，所以文案是「与服务端提供的版本不一致」，不是「有新版本」。
//
// 安全边界：这条链路本质是远程代码执行。指令走已鉴权的控制连接，下载只从 daemon
// 自己配置的 backend 拼地址（RPC 只给路径，不给完整 URL，否则就成了"服务端能让
// daemon 从任意地址下载并执行"）。sha256 防的是传输损坏，**防不住恶意服务端**
// ——那要靠代码签名，目前没有。

const (
	upgradeDownloadTimeout = 10 * time.Minute
	partialSuffix          = ".blade-upgrade"
	backupSuffix           = ".old"
)

// UpgradeProbe 是这台 daemon 的当前状态，用来判断该不该升级、能不能升级。
type UpgradeProbe struct {
	Exe      string `json:"exe"`
	Checksum string `json:"checksum"`
	Version  string `json:"version"`
	Commit   string `json:"commit"`
	Platform string `json:"platform"`
	// Writable 为 false 说明二进制装在当前用户改不动的地方（系统目录、属于 root），
	// 这时候必须明确失败，不能升级到一半。
	Writable bool `json:"writable"`
	// 手头正在进行的活。升级要重启进程，这些都会被打断。
	RunningCommands  int `json:"running_commands"`
	TerminalSessions int `json:"terminal_sessions"`
	NativeSessions   int `json:"native_sessions"`
}

// Busy 表示现在升级会打断正在进行的工作。
func (p UpgradeProbe) Busy() bool {
	return p.RunningCommands > 0 || p.TerminalSessions > 0 || p.NativeSessions > 0
}

// BusyReason 给人看的一句话，说清会打断什么。
func (p UpgradeProbe) BusyReason() string {
	if !p.Busy() {
		return ""
	}
	parts := make([]string, 0, 3)
	if p.RunningCommands > 0 {
		parts = append(parts, fmt.Sprintf("%d 条命令正在执行", p.RunningCommands))
	}
	if p.TerminalSessions > 0 {
		parts = append(parts, fmt.Sprintf("%d 个终端会话", p.TerminalSessions))
	}
	if p.NativeSessions > 0 {
		parts = append(parts, fmt.Sprintf("%d 个智能体会话", p.NativeSessions))
	}
	joined := parts[0]
	for _, extra := range parts[1:] {
		joined += "、" + extra
	}
	return joined + "；升级会重启连接程序，这些都会被中断"
}

// Probe 采集当前状态。
func (s *Server) Probe() UpgradeProbe {
	exe := currentExecutable()
	probe := UpgradeProbe{
		Exe:      exe,
		Version:  Version,
		Commit:   Commit,
		Platform: runtime.GOOS + "-" + runtime.GOARCH,
		Writable: pathWritable(exe),
	}
	if sum, err := fileChecksum(exe); err == nil {
		probe.Checksum = sum
	}

	s.runningMu.Lock()
	probe.RunningCommands = len(s.running)
	s.runningMu.Unlock()

	// 这两个 map 各有自己的锁，别拿 s.mu 去读——那把锁保护的是 extraRoots，
	// 用错了读到的是没有同步保证的状态。
	s.terminalMu.Lock()
	probe.TerminalSessions = len(s.terminalSessions)
	s.terminalMu.Unlock()

	s.nativeMu.Lock()
	probe.NativeSessions = len(s.nativeSessions)
	s.nativeMu.Unlock()
	return probe
}

// DownloadPath 是这台机器该取的二进制在服务端的路径。
//
// 只返回路径，由调用方拼自己配置的 backend——不接受外部传进来的完整 URL。
func DownloadPath() string {
	return "/api/daemon/download/" + runtime.GOOS + "-" + runtime.GOARCH
}

// ApplyUpgrade 下载、校验、替换二进制。**不负责重启**，由调用方决定什么时候重启。
//
// 返回替换后的二进制路径。
func ApplyUpgrade(backend, downloadPath, expectedChecksum string) (string, error) {
	exe := currentExecutable()
	if exe == "" {
		return "", fmt.Errorf("解析不出当前二进制路径")
	}
	if !pathWritable(exe) {
		return "", fmt.Errorf("没有权限替换 %s，请用有权限的账号重新安装", exe)
	}

	base, err := httpBaseURL(backend)
	if err != nil {
		return "", err
	}
	staged := exe + partialSuffix
	if err := downloadTo(base+downloadPath, staged); err != nil {
		os.Remove(staged)
		return "", err
	}
	defer os.Remove(staged) // 换成功之后这个名字已经不存在，Remove 是空操作

	sum, err := fileChecksum(staged)
	if err != nil {
		return "", fmt.Errorf("校验新二进制失败：%w", err)
	}
	if expectedChecksum != "" && sum != expectedChecksum {
		return "", fmt.Errorf(
			"新二进制校验和不匹配（期望 %s，实到 %s），已放弃升级",
			shortSum(expectedChecksum), shortSum(sum))
	}
	if sum == currentChecksum(exe) {
		return "", fmt.Errorf("服务端提供的二进制和当前运行的是同一个，无需升级")
	}
	if err := os.Chmod(staged, 0o755); err != nil {
		return "", fmt.Errorf("设置可执行权限失败：%w", err)
	}
	if err := swapBinary(staged, exe); err != nil {
		return "", err
	}
	return exe, nil
}

func downloadTo(url, dest string) error {
	client := &http.Client{Timeout: upgradeDownloadTimeout}
	resp, err := client.Get(url)
	if err != nil {
		return fmt.Errorf("下载新二进制失败：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("下载新二进制失败：%s", resp.Status)
	}
	file, err := os.Create(dest)
	if err != nil {
		return fmt.Errorf("写入临时文件失败：%w", err)
	}
	_, copyErr := io.Copy(file, resp.Body)
	closeErr := file.Close()
	if copyErr != nil {
		return fmt.Errorf("下载新二进制失败：%w", copyErr)
	}
	if closeErr != nil {
		return fmt.Errorf("写入临时文件失败：%w", closeErr)
	}
	return nil
}

func fileChecksum(path string) (string, error) {
	if path == "" {
		return "", fmt.Errorf("empty path")
	}
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func currentChecksum(exe string) string {
	sum, err := fileChecksum(exe)
	if err != nil {
		return ""
	}
	return sum
}

func shortSum(sum string) string {
	if len(sum) > 12 {
		return sum[:12]
	}
	return sum
}

// pathWritable 判断当前用户能不能替换这个文件。
//
// 看的是**所在目录**能不能写：替换用的是 rename，需要的是目录的写权限，
// 不是文件本身的。
func pathWritable(path string) bool {
	if path == "" {
		return false
	}
	dir := filepath.Dir(path)
	probe := filepath.Join(dir, ".blade-write-probe")
	file, err := os.OpenFile(probe, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return false
	}
	file.Close()
	os.Remove(probe)
	return true
}
