package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

var browserClosing atomic.Bool
var browserCloseOnce sync.Once

type managedBrowserPolicy struct {
	Enabled bool   `json:"enabled"`
	Source  string `json:"source"`
}

func managedPolicyPath() string {
	if socket := os.Getenv("BROWSERD_SOCKET_PATH"); socket != "" {
		return filepath.Join(filepath.Dir(socket), "browser.policy")
	}
	if _, err := os.Stat("/var/blade/daemon"); err == nil {
		return "/var/blade/daemon/browser.policy"
	}
	return "" // Standalone TCP browserd is not a BSS sandbox.
}

func readManagedBrowserPolicy() (managedBrowserPolicy, error) {
	path := managedPolicyPath()
	if path == "" {
		return managedBrowserPolicy{Enabled: true, Source: "standalone"}, nil
	}
	file, err := os.Open(path)
	if err != nil {
		return managedBrowserPolicy{}, errors.New("browser policy unavailable")
	}
	defer file.Close()
	var wire struct {
		Enabled *bool  `json:"enabled"`
		Source  string `json:"source"`
	}
	if err := json.NewDecoder(io.LimitReader(file, 4096)).Decode(&wire); err != nil || wire.Enabled == nil || wire.Source == "" {
		return managedBrowserPolicy{}, errors.New("invalid browser policy")
	}
	return managedBrowserPolicy{Enabled: *wire.Enabled, Source: wire.Source}, nil
}

func requireManagedBrowser() error {
	if browserClosing.Load() {
		return errors.New("BROWSER_CLOSING: 浏览器正在收尾，请等待完成")
	}
	policy, err := readManagedBrowserPolicy()
	if err != nil {
		return err
	}
	if !policy.Enabled {
		return errors.New("BROWSER_DISABLED: 浏览器已禁用，请联系管理员开启；不要重试、重启或自行安装浏览器")
	}
	return nil
}

func withBrowserPolicy(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		policy, err := readManagedBrowserPolicy()
		if err != nil {
			writeErr(w, http.StatusServiceUnavailable, "BROWSER_POLICY_UNAVAILABLE: 浏览器策略暂不可用")
			return
		}
		if !policy.Enabled {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "BROWSER_DISABLED", "message": "浏览器已禁用，请联系管理员开启；不要重试或自行启动", "source": policy.Source, "retryable": false}})
			return
		}
		if browserClosing.Load() {
			writeErr(w, 503, "BROWSER_CLOSING: 浏览器正在收尾")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func watchBrowserPolicy(ctx context.Context) {
	if managedPolicyPath() == "" {
		return
	}
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			policy, err := readManagedBrowserPolicy()
			if err != nil || !policy.Enabled {
				log.Printf("浏览器能力已关闭，正在收尾并释放资源")
				closeBrowserComponents("浏览器已禁用")
				os.Exit(0)
			}
		}
	}
}

// Stop capture and Chrome first, then allow encoding to finish. Long recordings
// must not be truncated just to report that resource release was immediate.
func closeBrowserComponents(reason string) {
	browserCloseOnce.Do(func() {
		browserClosing.Store(true)
		recMu.Lock()
		active := make([]*recorder, 0, len(recActive))
		for _, rec := range recActive {
			active = append(active, rec)
		}
		recMu.Unlock()
		for _, rec := range active {
			rec.setReason(reason)
			rec.stopOnce.Do(func() { close(rec.stop) })
		}
		Shutdown()
		for _, rec := range active {
			if _, err := rec.Stop(reason); err != nil {
				log.Printf("录屏收尾失败: %v", err)
			}
		}
	})
}
