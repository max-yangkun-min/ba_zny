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
	// 只等不查活着与否不够：固定端口如果已经被沙盒里别的进程占了（沙盒里跑的
	// 项目代码明确是不可信的，见 AGENTS.md），c.Start() 本身只是 fork+exec
	// 成功，websockify 自己真正 bind 失败会异步退出——等待期间它完全可能已经
	// 死了，这个函数之前照样把这个（已死的）cmd 当成功返回，actor 会把这个
	// 端口发布出去。/stream 拨这个端口时，端口可能已经被那个不可信进程在
	// websockify 退出之后的窗口里抢先绑上了，看画面的人的输入会被送进一个
	// 完全无关、不可信的进程，或者看到的画面是伪造的（Codex review 指出，
	// 不是能靠"拨号失败会重试"兜住的普通启动失败——重试的前提是"这次真的没
	// 监听成功"，不是"监听成功的其实是别人"）。TCP 端口的绑定在内核层面是
	// 互斥的：只要 cmd.Process 在等待窗口结束后还活着，这个端口就只能是它
	// 自己绑住的，不可能是等待期间冒出来的另一个进程——不需要再额外去查
	// /proc 底下这个 fd 具体绑的是哪个 socket。
	if !processAlive(c.Process.Pid) {
		return nil, nil, fmt.Errorf("拉起 websockify 失败(%s)：进程在就绪等待期间已经退出，"+
			"端口 %s 可能已经被占用", websockifyBin, listen)
	}
	return c, done, nil
}
