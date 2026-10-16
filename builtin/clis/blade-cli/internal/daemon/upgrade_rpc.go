package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"
)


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

var upgradeMu sync.Mutex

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
		return upgradeApplyResult{}, fmt.Errorf(
			"这台电脑的连接程序由桌面客户端管理，请通过客户端安装包更新")
	}

	staged, newVersion, err := prepareUpgrade(cfg, params.Checksum)
	if err != nil {
		return upgradeApplyResult{}, err
	}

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

func releaseIfOurs(cfg ClientConfig) {
	path := daemonPIDPath(cfg)
	if info, ok := readPIDInfo(path); ok && info.PID == os.Getpid() {
		_ = os.Remove(path)
	}
}

func (s *Server) handoverRuntime(ctx context.Context, cfg ClientConfig, staged string, finish func(ClientConfig, string) error) error {
	if err := s.shutdownRuntimeProcesses(ctx); err != nil {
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
