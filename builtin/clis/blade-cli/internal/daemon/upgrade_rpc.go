package daemon

import (
	"fmt"
	"os"
	"time"
)

// 升级的 RPC 入口。服务端下发指令，daemon 自己执行交接。

type upgradeApplyParams struct {
	// Checksum 是服务端那份二进制的 sha256。传输损坏时据此放弃。
	Checksum string `json:"checksum"`
	// Force 为 true 时不管手头有没有活都升级。默认拒绝，因为升级要重启进程，
	// 会打断执行中的命令、终端和智能体会话。
	Force bool `json:"force"`
}

type upgradeApplyResult struct {
	Started    bool   `json:"started"`
	OldVersion string `json:"old_version"`
	Message    string `json:"message"`
}

// applyUpgrade 执行一次交接式升级。
//
// 交接成功之后这个进程要退出，所以**先把应答发回去再退**——不然服务端只会看到
// 连接断开，拿不到结果。真正的退出放在后台，给应答留出送达的时间。
func (s *Server) applyUpgrade(params upgradeApplyParams) (upgradeApplyResult, error) {
	probe := s.Probe()
	if !probe.Writable {
		return upgradeApplyResult{}, fmt.Errorf(
			"没有权限替换 %s，请用有权限的账号重新安装", probe.Exe)
	}
	if probe.Busy() && !params.Force {
		return upgradeApplyResult{}, fmt.Errorf("%s", probe.BusyReason())
	}

	cfg := s.clientCfg
	if cfg.Backend == "" || cfg.Key == "" {
		return upgradeApplyResult{}, fmt.Errorf("这个 daemon 不是通过 connect 启动的，不能自我升级")
	}

	result, err := PerformHandoverUpgrade(cfg, params.Checksum)
	if err != nil {
		return upgradeApplyResult{}, err
	}

	// 接班进程已经连上并接管了这条 daemon 通道，这个进程功成身退。
	// 延后一点退出，让上面的应答先送出去。
	go func() {
		time.Sleep(2 * time.Second)
		releaseIfOurs(cfg)
		os.Exit(0)
	}()

	return upgradeApplyResult{
		Started:    true,
		OldVersion: result.OldVersion,
		Message: fmt.Sprintf("已升级到 %s（新进程 pid=%d），原进程即将退出",
			result.NewVersion, result.NewPID),
	}, nil
}

// releaseIfOurs 退出前只在记录仍然属于自己时才清理。
//
// 交接场景下记录已经被接班进程改写成它的 PID，这时候删掉会把新进程的记录一起
// 抹掉——那台电脑就再也管理不了了。
func releaseIfOurs(cfg ClientConfig) {
	path := daemonPIDPath(cfg)
	if info, ok := readPIDInfo(path); ok && info.PID == os.Getpid() {
		_ = os.Remove(path)
	}
}
