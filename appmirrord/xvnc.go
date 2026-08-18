// xvnc.go：虚拟显示器（Xvnc）懒启动 + 目标应用窗口撑满，供 app.go 的
// launchTarget 调用。Xvnc→websockify→noVNC 的人工围观链路是 WP1 既有范围，
// 这里只管"懒启动、供 computer CLI 直连"这一半，不碰推流。
package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	displayNum = envOr("APPMIRRORD_DISPLAY_NUM", "99")
	display    = ":" + displayNum
	xvncBin    = envOr("APPMIRRORD_XVNC_BIN", "Xtigervnc")
	xdotoolBin = envOr("APPMIRRORD_XDOTOOL_BIN", "xdotool")
	x11SockDir = envOr("APPMIRRORD_X11_SOCKET_DIR", "/tmp/.X11-unix") // 测试用桩 Xvnc 时可重定向，真实环境不覆盖

	xvncMu  sync.Mutex
	xvncCmd *exec.Cmd

	// socket 就绪等待预算：默认 50×100ms=5s，测试用桩 Xvnc（永远不建 socket，
	// 模拟启动卡住）时调小，不必真等 5s，见 xvnc_test.go。
	xvncReadyMaxAttempts = 50
	xvncReadyPollDelay   = 100 * time.Millisecond

	// 杀掉旧 Xvnc 进程之后，等它真正从进程表消失的预算：默认 10×100ms=1s，
	// 测试用桩进程验证时调小。见 killXvncProcessAndWaitForExit 头注释。
	xvncShutdownWaitMaxAttempts = 10
	xvncShutdownWaitPollDelay   = 100 * time.Millisecond
)

// x11SocketPath 是虚拟显示器就绪的判据：X11 unix socket 文件出现。
func x11SocketPath() string {
	return filepath.Join(x11SockDir, "X"+displayNum)
}

func xvncAlive() bool {
	if _, err := os.Stat(x11SocketPath()); err != nil {
		return false
	}
	xvncMu.Lock()
	defer xvncMu.Unlock()
	return xvncCmd != nil && xvncCmd.Process != nil
}

// ensureXvnc 确保虚拟显示器可用；已运行则跳过（懒启动是幂等的，不重复拉起）。
// width/height 只在首次启动时生效——运行期动态 resize 是 WP1 既有范围（前端面板
// 联动 SetDesktopSize，见 analysis.html「验证结果」补充验证），这个增量不涉及。
func ensureXvnc(width, height int) error {
	if xvncAlive() {
		return nil
	}
	xvncMu.Lock()
	defer xvncMu.Unlock()
	if xvncCmd != nil && xvncCmd.Process != nil {
		return nil // 双检：等锁期间可能已被别的请求拉起
	}

	geometry := fmt.Sprintf("%dx%d", width, height)
	// -SecurityTypes None：不叠加 VNC 密码认证。/stream 已经有 session 级鉴权
	// （authenticate_request）+ appmirrord 自身的 token 鉴权兜底（见 auth.go），
	// 跟 browserd 的 CDP 通道同一套安全边界；VNC 密码只会让 noVNC 客户端卡在
	// credentialsrequired（前端未处理，也不该处理——没有密码可填）。
	// -AlwaysShared：允许人工围观与 agent 同时连接同一块虚拟屏幕，不互相踢线
	// （design.md「与人工 VNC 围观/接管共存」一节的既有设计意图）。
	// -localhost：只监听回环接口。上面的"不叠加 VNC 密码认证"只在 RFB 端口本身
	// 不可从沙盒容器外直接触达的前提下成立——Xtigervnc 默认监听所有接口，容器
	// 走 bridge 网络时，同宿主机上另一个用户的沙盒容器能直接连这个容器的 IP:
	// RFB 端口，绕过 appmirrord/server 的鉴权代理，未授权围观/操控画面（跨用户
	// 隔离是平台强制安全边界之一，见 AGENTS.md「设计不变量」）。加上这个参数后
	// RFB 端口只接受同一容器网络命名空间内的回环连接，websockify 再转发给外部
	// （websockify.go 本身已经只绑 127.0.0.1，这里补齐上游 Xvnc 这一层）。
	// SIGKILL（shutdownXvnc、下面就绪超时那段清理、或者进程自己被系统 OOM
	// killer 杀掉）都不会给旧的 Xtigervnc 机会清理自己创建的 X11 unix socket
	// 文件——socket 路径名在进程被强杀之后依然留在文件系统上。下面的就绪判据
	// 只看这个路径存不存在，不区分"是这次刚拉起的进程自己建的"还是"上一个
	// 已经死掉的进程留下的陈旧路径"，会把陈旧路径误判成"已经就绪"，判据在
	// 第一次循环就直接命中返回，而实际上新进程可能还没真正绑定好——目标应用
	// 紧接着连上去发现根本没有进程在监听（ECONNREFUSED），启动随即失败
	// （Codex review 指出）。在真正拉起新进程之前主动清掉任何残留路径，保证
	// 接下来的就绪判据只会被这次真正新起的 Xvnc 自己创建的 socket 触发——不
	// 关心路径原本存不存在，不存在时 os.Remove 报错直接忽略即可。
	_ = os.Remove(x11SocketPath())

	cmd := exec.Command(
		xvncBin, display,
		"-geometry", geometry,
		"-depth", "24",
		"-SecurityTypes", "None",
		"-AlwaysShared",
		"-localhost",
	)
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("拉起虚拟显示器失败(%s): %w", xvncBin, err)
	}
	xvncCmd = cmd
	go func() {
		_ = cmd.Wait() // 收尸，避免僵尸进程
		xvncMu.Lock()
		stillCurrent := xvncCmd == cmd
		if stillCurrent {
			xvncCmd = nil
		}
		xvncMu.Unlock()
		if !stillCurrent {
			// xvncCmd 已经被换成别的实例（比如这次就绪超时被清理、随后另一次
			// ensureXvnc 又成功拉起了新的）——这次退出的不是当前真正在用的
			// Xvnc，不需要跟着收拾 current，交给那个新实例自己的生命周期管。
			return
		}
		// Xvnc 死了（不管是被 shutdownXvnc/就绪超时清理主动杀掉，还是自己崩溃、
		// 被系统 OOM killer 杀掉），如果这时候还有一个目标应用记在 current 上、
		// 认为自己在正常跑，它其实已经没有显示器可用了——不清掉的话：同一条
		// exec/args 的下一次 launch 请求会直接复用这条"看起来在跑"的旧记录，
		// 根本不会调用 ensureXvnc 去重新拉起显示器；不同 exec/args 的请求会被
		// "已有其他目标在运行"拒绝；/health 也会继续汇报 running:true——镜像
		// 永久卡死，只能等目标自己退出或者被空闲回收才能恢复；目标进程本身
		// 也可能还活着，光清 current 不杀它会变成一个孤儿进程（Codex review
		// 指出）。先在 targetMu 下读一次 current 当 guard，再交给
		// killAndClearTargetIfCurrent 处理：guard 匹配才真的杀+清，避免这段
		// 时间里 current 已经被换成一个依赖别的、健康的 Xvnc 实例的新目标
		// （不能在这里直接嵌套持有 targetMu 再去杀进程/关 websockify，那是
		// targetMu→（进程 kill/websockifyMu）的加锁顺序，跟这个 goroutine
		// 已经放开 xvncMu 之后才走到这里的顺序一致，不会跟 shutdownTarget
		// 等既有路径反向加锁死锁）。websockify 这时候还在空转、连着一块已经
		// 死掉的 Xvnc，不管有没有目标依赖它，都顺手关掉。
		targetMu.Lock()
		guard := current
		targetMu.Unlock()
		if guard != nil {
			killAndClearTargetIfCurrent(guard)
		}
		shutdownWebsockify()
	}()

	for i := 0; i < xvncReadyMaxAttempts; i++ {
		if _, err := os.Stat(x11SocketPath()); err == nil {
			return nil
		}
		time.Sleep(xvncReadyPollDelay)
	}
	// 真实复现过的坑：如果只返回错误、不清理，xvncCmd 仍然指向这个卡住（或者
	// 慢到预算内没建出 socket）的进程——下一次 ensureXvnc 的双检
	// （xvncCmd != nil && xvncCmd.Process != nil）只看"有没有进程 handle"，不看
	// socket 是否真的就绪，会误判"已经在跑"直接放行，导致目标应用被拉起去连
	// 一块从来没真正就绪过的显示器。杀掉这个卡住的进程、清空 xvncCmd，让下一次
	// 调用能从头重新尝试拉起 Xvnc，而不是永远卡在这个坏状态上。
	//
	// 不需要再 Lock：函数顶部的 xvncMu.Lock() + defer Unlock() 覆盖了整个函数体
	// （含上面这段等待），这里已经持有锁，再 Lock 一次会自锁死——这是最初实现
	// 这段修复时真实踩过的坑，写下来提醒后面别重蹈覆辙。
	if xvncCmd == cmd {
		xvncCmd = nil
		killXvncProcessAndWaitForExit(cmd)
	}
	return fmt.Errorf("虚拟显示器 %s 启动后 socket 未就绪", display)
}

func shutdownXvnc() {
	xvncMu.Lock()
	if xvncCmd == nil || xvncCmd.Process == nil {
		xvncMu.Unlock()
		return
	}
	cmd := xvncCmd
	xvncCmd = nil
	xvncMu.Unlock() // 先放锁再等旧进程真正退出，不用为这最多 1 秒的等待占着锁
	killXvncProcessAndWaitForExit(cmd)
}

// killXvncProcessAndWaitForExit 杀掉 cmd 代表的 Xvnc 进程，并尽量等它真正从
// 进程表消失再返回。Process.Kill() 只是发送 SIGKILL，不等进程真正退出——
// SIGKILL 投递和内核真正回收该进程（含它占用的 RFB 监听端口、X11 unix
// socket、`/tmp/.X<display>-lock` 锁文件）之间有一段短暂窗口。如果紧跟着
// ensureXvnc 立刻在同一个 display 号上拉起替代实例，新进程可能撞见旧进程
// 还没让出的这些资源直接启动失败，让一次原本正常的 launch 白白报错（Codex
// review 指出）。轮询等旧进程真的消失，预算给到 1 秒，足够覆盖正常的内核
// 回收延迟；等不到也不无限阻塞——后续调用方该失败还是会失败，只是把这个
// 窗口尽量缩小，不是彻底消除。
func killXvncProcessAndWaitForExit(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Kill()
	for i := 0; i < xvncShutdownWaitMaxAttempts && processAlive(pid); i++ {
		time.Sleep(xvncShutdownWaitPollDelay)
	}
}

// fitWindow 把目标应用的主窗口撑满虚拟屏幕（轻量窗口管理，不是完整窗口管理器）。
// 应用窗口创建有延迟，重试几次；最佳努力，失败不影响 launch 本身成功——第一次
// 真实验证时若发现这对某些 GUI 工具包不够用，再按需加窗口管理器，不预先设计
// （见 analysis.html「窗口管理要求」）。
//
// 同一个 PID 下可能不止一个顶层窗口（加载提示/工具提示/对话框，真实验证时见过
// 同一个目标同时有 2~3 个）。早期实现对 `search --pid` 匹配到的所有窗口发同一条
// windowmove/windowsize 链式命令，真实复现过：一个 200x80 的小提示窗口也被撑成
// 了目标分辨率，真正的主窗口反而没被处理成功（部分窗口拒绝 resize 导致链式命令
// 整体失败，10 次重试全部落空，主窗口停留在应用自己创建时的默认小尺寸）。用
// 「该 PID 下面积最大的窗口就是主窗口」这个通用启发式（不识别具体软件的窗口
// 标题/类名，跟这层代码"不写任何应用专属分支"的既定原则一致）只精确处理这一个
// 窗口，不动其余的。
//
// 两层真实竞态，早期版本（10 次 × 300ms ≈ 3s，resize 命令一返回 nil 就收工）
// 都没扛住：① 有的应用创建/稳定主窗口比 3s 慢（真实复现过，同一个目标有时几秒
// 内就绪、有时超过 3s），预算不够长，还没等到窗口出现就放弃了；② resize 命令
// 本身成功不代表结果稳定——应用自己的初始化逻辑可能在这之后又把窗口尺寸改回
// 它自己的默认值（真实复现过：手动 resize 到目标尺寸立刻生效，但 fitWindow
// 在窗口刚出现的瞬间做同样的操作却不生效，就是因为那一刻应用还在自己调整）。
// 现在的策略：预算拉长到 ~12s；且不是「resize 一次返回 nil 就走」，而是每轮都
// 重新量一次当前尺寸，量到目标尺寸后还要连续多轮保持稳定（应用不再跟你打架）
// 才收工，没达到目标就继续 resize，两者都覆盖到。
//
// bin 由调用方在起 goroutine 那一刻传入（而不是这里直接读全局 xdotoolBin），
// 避免与「全局配置只在测试里会变」这件事产生数据竞争，见 app_test.go/e2e_test.go。
const (
	fitWindowMaxAttempts  = 40 // × fitWindowRetryDelay ≈ 12s 总预算
	fitWindowRetryDelay   = 300 * time.Millisecond
	fitWindowStableRounds = 3 // 连续这么多轮尺寸都对，才认为应用不会再自己改回去
)

func fitWindow(bin string, pid, width, height int) {
	stable := 0
	for i := 0; i < fitWindowMaxAttempts; i++ {
		if !processAlive(pid) {
			return // 目标已经退出，别再白等
		}
		id, ok := largestWindowForPID(bin, pid)
		if !ok {
			stable = 0
			time.Sleep(fitWindowRetryDelay)
			continue
		}
		if w, h, sizeOK := windowSize(bin, id); sizeOK && w == width && h == height {
			stable++
			if stable >= fitWindowStableRounds {
				return
			}
			time.Sleep(fitWindowRetryDelay)
			continue
		}
		stable = 0
		env := append(os.Environ(), "DISPLAY="+display)
		moveCmd := exec.Command(bin, "windowmove", id, "0", "0")
		moveCmd.Env = env
		sizeCmd := exec.Command(bin, "windowsize", id, fmt.Sprint(width), fmt.Sprint(height))
		sizeCmd.Env = env
		_ = moveCmd.Run()
		_ = sizeCmd.Run()
		time.Sleep(fitWindowRetryDelay)
	}
}

// largestWindowForPID 返回 pid 名下面积最大的窗口 ID（xdotool 认的字符串形式）；
// 一个窗口都找不到时返回 ok=false。
func largestWindowForPID(bin string, pid int) (id string, ok bool) {
	searchCmd := exec.Command(bin, "search", "--pid", fmt.Sprint(pid))
	searchCmd.Env = append(os.Environ(), "DISPLAY="+display)
	out, err := searchCmd.Output()
	if err != nil {
		return "", false
	}
	bestID, bestArea := "", -1
	for _, candidate := range strings.Fields(string(out)) {
		w, h, sizeOK := windowSize(bin, candidate)
		if !sizeOK {
			continue
		}
		if area := w * h; area > bestArea {
			bestID, bestArea = candidate, area
		}
	}
	return bestID, bestID != ""
}

// windowSize 用 `xdotool getwindowgeometry --shell` 拿 WIDTH/HEIGHT——shell 变量
// 格式（WINDOW=/X=/Y=/WIDTH=/HEIGHT=/SCREEN=，每行一个）比解析人类可读的
// "Geometry: WxH" 文本更不容易因为 xdotool 版本差异改措辞而碎掉。
func windowSize(bin, id string) (width, height int, ok bool) {
	cmd := exec.Command(bin, "getwindowgeometry", "--shell", id)
	cmd.Env = append(os.Environ(), "DISPLAY="+display)
	out, err := cmd.Output()
	if err != nil {
		return 0, 0, false
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if v, found := strings.CutPrefix(line, "WIDTH="); found {
			width, _ = strconv.Atoi(v)
		} else if v, found := strings.CutPrefix(line, "HEIGHT="); found {
			height, _ = strconv.Atoi(v)
		}
	}
	return width, height, width > 0 && height > 0
}
