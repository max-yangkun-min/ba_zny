// websockify.go：拉起 websockify，把 Xvnc 的 RFB 端口转成本地 WS 端口。
// 只监听容器内 loopback，不对外发布——对外的唯一入口是 stream.go 的
// /stream，由 appmirrord 自己反向代理出去。参数化了监听端口/RFB 端口之后，
// 同一个进程里可以安全地并发管理多个 websockify 实例（按 session 各自
// 一份），调用方（actor）负责保证同一个端口不会被两个 session 同时使用
// （见 pool.go 的槽位分配）。
package main

import (
	"fmt"
	"os/exec"
	"strconv"
	"time"
)

var (
	websockifyBin         = envOr("APPMIRRORD_WEBSOCKIFY_BIN", "websockify")
	websockifyPortBaseStr = envOr("APPMIRRORD_WEBSOCKIFY_PORT", "6080")
)

// websockifyPortBase 是 websockify 监听端口池子的起始值，池子里第 i 个槽位
// 用 websockifyPortBase()+i。max=1 时退化成现状的单一固定值。
func websockifyPortBase() int {
	n, err := strconv.Atoi(websockifyPortBaseStr)
	if err != nil {
		return 6080
	}
	return n
}

// startWebsockify 拉起一个新的 websockify 实例，返回代表它的 *exec.Cmd 与
// 一个在进程真正退出时会被关闭的 channel（exited）——语义跟 startXvnc 一致，
// 见其头注释关于"只调用一次 Wait"的说明。
func startWebsockify(listenPort string, rfbPort int) (cmd *exec.Cmd, exited <-chan struct{}, err error) {
	target := fmt.Sprintf("127.0.0.1:%d", rfbPort)
	listen := fmt.Sprintf("127.0.0.1:%s", listenPort)
	c := exec.Command(websockifyBin, listen, target)
	c.Stdout = nil
	c.Stderr = nil
	if startErr := c.Start(); startErr != nil {
		return nil, nil, fmt.Errorf("拉起 websockify 失败(%s): %w", websockifyBin, startErr)
	}
	done := make(chan struct{})
	go func() {
		_ = c.Wait() // 收尸，避免僵尸进程；同时是这个进程唯一一次 Wait 调用
		close(done)
	}()

	// websockify 启动是异步监听，给一点时间起来；不像 Xvnc 有明确的 socket 文件可轮询，
	// 固定短暂等待即可——stream.go 拨号失败会重试，不依赖这里精确判断就绪。
	time.Sleep(300 * time.Millisecond)
	return c, done, nil
}
