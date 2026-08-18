// websockify.go：懒启动 websockify，把 Xvnc 的 RFB 端口转成本地 WS 端口。
// 只监听容器内 loopback，不对外发布——对外的唯一入口是 stream.go 的 /stream，
// 由 appmirrord 自己反向代理出去（见 design-wp2-wp3.md 第 2 节）。
package main

import (
	"fmt"
	"os/exec"
	"strconv"
	"sync"
	"time"
)

var (
	websockifyBin  = envOr("APPMIRRORD_WEBSOCKIFY_BIN", "websockify")
	websockifyPort = envOr("APPMIRRORD_WEBSOCKIFY_PORT", "6080")

	websockifyMu  sync.Mutex
	websockifyCmd *exec.Cmd
)

// rfbPort 是 TigerVNC 按 display 号换算的默认 RFB 端口（5900+display），不是
// 单独配置项——这是 TigerVNC 的既定规则，不是本项目的选型。
func rfbPort() int {
	n, err := strconv.Atoi(displayNum)
	if err != nil {
		n = 99
	}
	return 5900 + n
}

func websockifyAlive() bool {
	websockifyMu.Lock()
	defer websockifyMu.Unlock()
	return websockifyCmd != nil && websockifyCmd.Process != nil
}

// ensureWebsockify 懒启动 websockify；已运行则跳过（幂等，同 ensureXvnc 的模式）。
func ensureWebsockify() error {
	if websockifyAlive() {
		return nil
	}
	websockifyMu.Lock()
	defer websockifyMu.Unlock()
	if websockifyCmd != nil && websockifyCmd.Process != nil {
		return nil // 双检
	}

	target := fmt.Sprintf("127.0.0.1:%d", rfbPort())
	listen := fmt.Sprintf("127.0.0.1:%s", websockifyPort)
	cmd := exec.Command(websockifyBin, listen, target)
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("拉起 websockify 失败(%s): %w", websockifyBin, err)
	}
	websockifyCmd = cmd
	go func() {
		_ = cmd.Wait() // 收尸，避免僵尸进程
		websockifyMu.Lock()
		if websockifyCmd == cmd {
			websockifyCmd = nil
		}
		websockifyMu.Unlock()
	}()

	// websockify 启动是异步监听，给一点时间起来；不像 Xvnc 有明确的 socket 文件可轮询，
	// 固定短暂等待即可——stream.go 拨号失败会重试，不依赖这里精确判断就绪。
	time.Sleep(300 * time.Millisecond)
	return nil
}

func shutdownWebsockify() {
	websockifyMu.Lock()
	defer websockifyMu.Unlock()
	if websockifyCmd == nil || websockifyCmd.Process == nil {
		return
	}
	_ = websockifyCmd.Process.Kill()
	websockifyCmd = nil
}
