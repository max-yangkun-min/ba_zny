// cache.go：按会话缓存"当前目标"，减少交互动词重复往返 appmirrord。
// 命名/隔离策略照抄 chrome-cli 按 BLADE_SESSION_ID 拆分文件的做法。
package main

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
)

var sessionID = strings.TrimSpace(os.Getenv("BLADE_SESSION_ID"))

var sessionSanitizer = regexp.MustCompile(`[^A-Za-z0-9_.-]`)

// sessionSuffix 无 BLADE_SESSION_ID（用户手动终端调试）时退化为空后缀，落到固定
// 缓存路径，方便技术团队调试而不是报错拒绝（需求 6 验收标准 3）。
func sessionSuffix() string {
	if sessionID == "" {
		return ""
	}
	s := sessionSanitizer.ReplaceAllString(sessionID, "_")
	if len(s) > 64 {
		s = s[:64]
	}
	return "-" + s
}

func cachePath() string {
	if v := os.Getenv("BLADE_COMPUTER_CACHE"); v != "" {
		return v
	}
	return "/tmp/blade-computer-cli" + sessionSuffix() + ".json"
}

type cachedTarget struct {
	Exec string   `json:"exec"`
	Args []string `json:"args"`
	// Cwd 是最初那次 computer launch 时的工作目录（见 launchRequest.Cwd
	// 头注释），不是"当前调用这条命令时"的工作目录——ensureAlive 用缓存的
	// exec/args/cwd 重新调用一次 launch 做静默唤醒时必须原样复用这份，不能
	// 换成 currentCwd()：交互动词（screenshot/click 等）完全可能在跟最初
	// launch 不同的目录下执行，appmirrord 现在把 cwd 也算进"这是不是同一次
	// launch"的判据里（Codex review 指出），唤醒调用如果带着错误的 cwd，
	// 会被当成一次新的 launch 请求，把正在跑的目标当场收掉重启，用户还没
	// 保存的状态就丢了。
	Cwd     string `json:"cwd"`
	Display string `json:"display"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

// loadCache 返回 nil（无 error）表示本会话尚未 launch 过任何目标，或缓存文件
// 已损坏——两种情况下调用方都应该把它当"没有目标"处理，重新 launch 会覆盖。
func loadCache() (*cachedTarget, error) {
	b, err := os.ReadFile(cachePath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var t cachedTarget
	if json.Unmarshal(b, &t) != nil {
		return nil, nil
	}
	return &t, nil
}

func saveCache(t cachedTarget) error {
	b, err := json.MarshalIndent(t, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(cachePath(), b, 0o600)
}
