package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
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
	start      func(error)
	Started    bool   `json:"started"`
	OldVersion string `json:"old_version"`
	NewVersion string `json:"new_version"`
	Message    string `json:"message"`
}

// upgradeMu 让同一个 daemon 上的升级串行。
//
// 两个升级请求同时到达（设置页和 CLI、或两个浏览器标签）时，两个 RPC 在各自的
// goroutine 里跑，却共用同一个 .blade-upgrade 暂存路径和 .old 备份：下载会互相
// 截断，换文件时一方可能删掉另一方唯一的回滚副本，还会拉起两个竞争的接班进程。
// 最坏结果是这台机器上没有可用的可执行文件。
var upgradeMu sync.Mutex

// applyUpgrade 执行一次交接式升级。
//
// 分两段：**所有可能失败的准备工作在应答之前做完**，真正的交接放到后台。
//
// 这样安排是必须的，不是为了好看：交接会让接班进程连上服务端，而服务端的
// DaemonRegistry.register() 会 reject 掉老连接上所有挂起的请求——包括这个
// upgrade_apply 自己。等交接完再应答的话，二进制明明换好了、新进程也跑起来了，
// 界面和 CLI 却收到 409 失败。
func (s *Server) applyUpgrade(params upgradeApplyParams) (upgradeApplyResult, error) {
	if !upgradeMu.TryLock() {
		return upgradeApplyResult{}, fmt.Errorf("这台电脑已经在升级中了，请等它完成")
	}
	unlocked := false
	unlock := func() {
		if !unlocked {
			unlocked = true
			upgradeMu.Unlock()
		}
	}
	defer func() {
		// 只有走到后台交接那一步才把锁交给后台协程释放；中途返回都在这里解开。
		unlock()
	}()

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
		return upgradeApplyResult{}, fmt.Errorf(
			"这个 daemon 不是通过 connect 启动的，不能自我升级")
	}
	if cfg.Managed {
		// 托管实例归桌面客户端安装包管理：原地自升级会换掉客户端正在管理的二进制，
		// 让客户端之后停止/升级时找不到自己的进程。给可理解的提示，不靠前端藏按钮。
		return upgradeApplyResult{}, fmt.Errorf(
			"这台电脑的连接程序由桌面客户端管理，请通过客户端安装包更新")
	}

	// 下载、校验、确认新二进制能执行。这些都可能失败，必须在应答之前做完——
	// 一旦进入交接阶段，我们就没有可靠的渠道把失败报回去了。
	staged, newVersion, err := prepareUpgrade(cfg, params.Checksum)
	if err != nil {
		return upgradeApplyResult{}, err
	}

	// 交接放到后台，锁跟着交过去。
	unlocked = true
	start := func(writeErr error) {
		if writeErr != nil {
			_ = os.Remove(staged)
			upgradeMu.Unlock()
			return
		}
		go func() {
			defer upgradeMu.Unlock()
			defer os.Remove(staged)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			err := s.handoverRuntime(ctx, cfg, staged, finishHandover)
			cancel()
			if err != nil {
				fmt.Fprintf(os.Stderr, "upgrade handover failed: %v\n", err)
				return
			}

			// 接班进程已经连上并接管了这条 daemon 通道，功成身退。
			time.Sleep(time.Second)
			releaseIfOurs(cfg)
			os.Exit(0)
		}()
	}

	return upgradeApplyResult{
		start:      start,
		Started:    true,
		OldVersion: VersionLabel(Version, Commit),
		NewVersion: newVersion,
		Message: fmt.Sprintf(
			"已下载 %s 并校验通过，正在切换；新版本连上后原进程会自动退出", newVersion),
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

// Keep receiver ownership sequencing independent of binary replacement details.
func (s *Server) handoverRuntime(ctx context.Context, cfg ClientConfig, staged string, finish func(ClientConfig, string) error) error {
	if err := s.shutdownRuntimeProcesses(ctx); err != nil {
		// No successor has been spawned; retain in-flight gates when resuming.
		s.resumeAfterConfirmedRollback()
		return fmt.Errorf("upgrade quiesce failed: %w", err)
	}
	if s.disconnectForHandover != nil {
		s.disconnectForHandover()
	}
	if err := finish(cfg, staged); err != nil {
		var failure *handoverFailure
		if errors.As(err, &failure) && failure.rollbackSafe {
			s.resumeAfterConfirmedRollback()
		}
		return err
	}
	return nil
}
