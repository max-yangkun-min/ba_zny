// xvnc.go：虚拟显示器（Xvnc）拉起/回收 + 目标应用窗口撑满，供 actor.go 的
// launchWorker 调用。这些函数只做 I/O，不碰任何共享状态——参数化了
// display 号之后，同一个进程里可以安全地并发管理多块虚拟屏幕（按 session
// 各自一份），调用方（actor）负责保证同一个 display 号不会被两个 session
// 同时使用（见 pool.go 的槽位分配）。
package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

var (
	displayNumBaseStr = envOr("APPMIRRORD_DISPLAY_NUM", "99")
	xvncBin           = envOr("APPMIRRORD_XVNC_BIN", "Xtigervnc")
	xdotoolBin        = envOr("APPMIRRORD_XDOTOOL_BIN", "xdotool")
	x11SockDir        = envOr("APPMIRRORD_X11_SOCKET_DIR", "/tmp/.X11-unix") // 测试用桩 Xvnc 时可重定向，真实环境不覆盖

	// socket 就绪等待预算：默认 50×100ms=5s，测试用桩 Xvnc（永远不建 socket，
	// 模拟启动卡住）时调小，不必真等 5s，见 xvnc_test.go。
	xvncReadyMaxAttempts atomic.Int32
	xvncReadyPollDelayNs atomic.Int64

	// 杀掉旧 Xvnc 进程之后，等它真正从进程表消失的预算：默认 10×100ms=1s，
	// 测试用桩进程验证时调小。见 killXvncProcessAndWaitForExit 头注释。
	//
	// 用 atomic 而不是普通 var（CI 上真实炸过的坑）：actor 的 teardown 是
	// 一个不受 asyncWorkers 追踪、脱离测试生命周期的 fire-and-forget
	// goroutine（见 beginTeardown），上一个测试起的 actor 可能仍有这样的
	// goroutine在跑（比如它管理的目标进程碰巧此时退出，触发
	// handleTargetExited→beginTeardown→这里的轮询），跟当前测试
	// t.Cleanup 里对这两个值的写入并发，被 -race 抓到。普通 int/Duration
	// 在这种跨测试生命周期重叠下不是并发安全的，改成 atomic 类型后读写
	// 双方都不再是数据竞争，不需要保证"上一个测试的所有 goroutine 都已
	// 退出"这个更难维护的时序前提。
	xvncShutdownWaitMaxAttempts atomic.Int32
	xvncShutdownWaitPollDelayNs atomic.Int64
)

func init() {
	xvncReadyMaxAttempts.Store(50)
	xvncReadyPollDelayNs.Store(int64(100 * time.Millisecond))
	xvncShutdownWaitMaxAttempts.Store(10)
	xvncShutdownWaitPollDelayNs.Store(int64(100 * time.Millisecond))
}

// displayNumBase 是 display 号池子的起始值，池子里第 i 个槽位用
// displayNumBase()+i。max=1 时退化成现状的单一固定值。
func displayNumBase() int {
	n, err := strconv.Atoi(displayNumBaseStr)
	if err != nil {
		return 99
	}
	return n
}

// x11SocketPath 是虚拟显示器就绪的判据：X11 unix socket 文件出现。
func x11SocketPath(displayNum string) string {
	return filepath.Join(x11SockDir, "X"+displayNum)
}

// xvncAliveFor 判断某个 display 号对应的 Xvnc 实例（由 cmd 代表）是否仍然
// 就绪可用：socket 文件存在 且 进程本身仍然存活。cmd 由调用方持有——这里
// 不再依赖一个全局"当前 Xvnc 进程句柄"，因为现在同一进程内可能同时有多个
// display 各自独立运行。
func xvncAliveFor(displayNum string, cmd *exec.Cmd) bool {
	if _, err := os.Stat(x11SocketPath(displayNum)); err != nil {
		return false
	}
	return cmd != nil && cmd.Process != nil && processAlive(cmd.Process.Pid)
}

// startXvncProcess 只负责把 Xvnc 进程本身拉起来（exec.Command+Start），不
// 等它的 X11 socket 真正就绪。真实存在的坑（Codex review 指出）：等 socket
// 就绪最长要 xvncReadyMaxAttempts×xvncReadyPollDelay（默认 5s），如果这一步
// 跟 startXvnc 合在一起做，调用方（launchWorker）只能在整个函数返回之后才
// 把这个进程登记进 shutdownGuard——这 5 秒窗口里进程已经真实存在，却没有
// 任何机制知道它，main.go 的优雅关闭只给 2 秒预算，等不到就直接 os.Exit，
// 这个刚拉起、还没来得及登记的 Xvnc 会变成真正的 OS 级孤儿，占着
// display/RFB 端口不放，换上来的新进程对它一无所知，下次在同一个端口上
// 直接撞车。调用方必须在这个函数成功返回、拿到非 nil 的 cmd 之后立刻登记
// 清理函数，再调用 waitXvncReady 等就绪——不能颠倒这个顺序。
//
// 返回值语义（cmd/exited）同原 startXvnc：exited 是一个在进程真正退出时
// 会被关闭的 channel，调用方交给 actor 派生的 watcher goroutine 去等，不
// 需要、也不能再对同一个 *exec.Cmd 调用一次 Wait()。
//
// width/height 只在这次启动时生效——运行期动态 resize 是既有范围（前端面板
// 联动 SetDesktopSize），这个函数不涉及。
func startXvncProcess(displayNum string, width, height int) (cmd *exec.Cmd, exited <-chan struct{}, err error) {
	socketPath := x11SocketPath(displayNum)
	// SIGKILL 不会给旧的 Xtigervnc 机会清理自己创建的 X11 unix socket 文件——
	// socket 路径名在进程被强杀之后依然留在文件系统上。下面的就绪判据只看
	// 这个路径存不存在，不区分"是这次刚拉起的进程自己建的"还是"上一个已经
	// 死掉的进程留下的陈旧路径"，会把陈旧路径误判成"已经就绪"。在真正拉起
	// 新进程之前主动清掉任何残留路径，保证接下来的就绪判据只会被这次真正
	// 新起的 Xvnc 自己创建的 socket 触发。
	_ = os.Remove(socketPath)

	geometry := fmt.Sprintf("%dx%d", width, height)
	// -SecurityTypes None：不叠加 VNC 密码认证。/stream 已经有 session 级鉴权
	// + appmirrord 自身的 token 鉴权兜底（见 auth.go）。
	// -AlwaysShared：允许人工围观与 agent 同时连接同一块虚拟屏幕，不互相踢线。
	// -localhost：只监听回环接口，避免同宿主机上另一个用户的沙盒容器直接连
	// 这个容器的 IP:RFB 端口，绕过 appmirrord/server 的鉴权代理。
	c := exec.Command(
		xvncBin, ":"+displayNum,
		"-geometry", geometry,
		"-depth", "24",
		"-SecurityTypes", "None",
		"-AlwaysShared",
		"-localhost",
	)
	c.Stdout = nil
	c.Stderr = nil
	if startErr := c.Start(); startErr != nil {
		return nil, nil, fmt.Errorf("拉起虚拟显示器失败(%s): %w", xvncBin, startErr)
	}
	done := make(chan struct{})
	go func() {
		_ = c.Wait() // 收尸，避免僵尸进程；同时是这个进程唯一一次 Wait 调用
		close(done)
	}()
	return c, done, nil
}

// waitXvncReady 轮询等 cmd 对应的 Xvnc 真正建好它的 X11 socket——调用方
// 必须已经把 cmd 登记进 shutdownGuard（见 startXvncProcess 头注释）再调用
// 这个函数。超时未就绪时会自己杀掉这个卡住的进程再返回错误，调用方不需要
// 额外清理，也不会有任何 session 引用这个实例。
//
// 每轮除了看 socket 存不存在，还顺带查一下进程是否还活着（Codex review
// 指出）：早期实现只登记了 shutdownGuard、没管这个循环本身——shutdown 期间
// guard 确实会立刻杀掉这个进程，但这个循环对此一无所知，还是会傻等到
// xvncReadyMaxAttempts×xvncReadyPollDelay（默认 5s）耗尽才返回，把
// launchWorker（进而 asyncWorkers.Wait()）拖住这么久，只是把"进程变成 OS
// 孤儿"换成了"优雅关闭被一个已经死掉的进程的收尾拖慢"，没有把问题彻底
// 解决。进程一旦不在了就没有理由继续等它的 socket 出现，立刻返回错误，
// 不需要再调用 killXvncProcessAndWaitForExit——它已经死了，c.Wait() 那个
// 收尸 goroutine（见 startXvncProcess）会正常收掉，不会有僵尸进程。
func waitXvncReady(cmd *exec.Cmd, displayNum string) error {
	socketPath := x11SocketPath(displayNum)
	maxAttempts := xvncReadyMaxAttempts.Load()
	pollDelay := time.Duration(xvncReadyPollDelayNs.Load())
	for i := int32(0); i < maxAttempts; i++ {
		if _, statErr := os.Stat(socketPath); statErr == nil {
			return nil
		}
		if cmd.Process == nil || !processAlive(cmd.Process.Pid) {
			return fmt.Errorf("虚拟显示器 :%s 的进程已经退出，等不到 socket 就绪", displayNum)
		}
		time.Sleep(pollDelay)
	}
	killXvncProcessAndWaitForExit(cmd)
	return fmt.Errorf("虚拟显示器 :%s 启动后 socket 未就绪", displayNum)
}

// startXvnc 是 startXvncProcess+waitXvncReady 的组合便利封装，只供不需要
// 精细控制 shutdownGuard 登记时机的调用方（单测）使用——生产路径
// （launchWorker）必须分开调用两步，见 startXvncProcess 头注释。
func startXvnc(displayNum string, width, height int) (cmd *exec.Cmd, exited <-chan struct{}, err error) {
	cmd, exited, err = startXvncProcess(displayNum, width, height)
	if err != nil {
		return nil, nil, err
	}
	if err := waitXvncReady(cmd, displayNum); err != nil {
		return nil, nil, err
	}
	return cmd, exited, nil
}

// killXvncProcessAndWaitForExit 杀掉 cmd 代表的 Xvnc 进程，并尽量等它真正从
// 进程表消失再返回。Process.Kill() 只是发送 SIGKILL，不等进程真正退出——
// SIGKILL 投递和内核真正回收该进程（含它占用的 RFB 监听端口、X11 unix
// socket、`/tmp/.X<display>-lock` 锁文件）之间有一段短暂窗口。如果紧跟着
// 在同一个 display 号上拉起替代实例，新进程可能撞见旧进程还没让出的这些
// 资源直接启动失败。轮询等旧进程真的消失，预算给到 1 秒，足够覆盖正常的
// 内核回收延迟；等不到也不无限阻塞——只是把这个窗口尽量缩小，不是彻底消除。
func killXvncProcessAndWaitForExit(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Kill()
	maxAttempts := xvncShutdownWaitMaxAttempts.Load()
	pollDelay := time.Duration(xvncShutdownWaitPollDelayNs.Load())
	for i := int32(0); i < maxAttempts && processAlive(pid); i++ {
		time.Sleep(pollDelay)
	}
}

// fitWindow 把目标应用的主窗口撑满虚拟屏幕（轻量窗口管理，不是完整窗口管理器）。
// 应用窗口创建有延迟，重试几次；最佳努力，失败不影响 launch 本身成功。
//
// 同一个 PID 下可能不止一个顶层窗口（加载提示/工具提示/对话框）。用「该 PID
// 下面积最大的窗口就是主窗口」这个通用启发式（不识别具体软件的窗口标题/
// 类名）只精确处理这一个窗口，不动其余的。
//
// 两层竞态：① 有的应用创建/稳定主窗口比几秒慢，预算拉长到 ~12s；② resize
// 命令本身成功不代表结果稳定——应用自己的初始化逻辑可能之后又把窗口尺寸
// 改回默认值，所以不是"resize 一次返回 nil 就走"，而是每轮都重新量一次
// 当前尺寸，量到目标尺寸后还要连续多轮保持稳定才收工。
//
// bin/display 由调用方传入而不是读全局变量，避免与"配置只在测试里会变"
// 产生数据竞争，也是这次改动的一部分——display 现在是按 session 分配的，
// 不再有唯一的全局值。
const (
	fitWindowMaxAttempts  = 40 // × fitWindowRetryDelay ≈ 12s 总预算
	fitWindowRetryDelay   = 300 * time.Millisecond
	fitWindowStableRounds = 3 // 连续这么多轮尺寸都对，才认为应用不会再自己改回去
)

// fitWindow 的 pid 参数在 Setpgid:true 拉起时同时也是进程组 ID（新进程是自己
// 那个组的组长）。不少桌面启动器会 fork 出真正的 GUI 子进程后自己退出——这种
// daemonizing 交接场景下，传进来的 pid 本身可能已经退出，只有同组的子进程还
// 活着，窗口也是子进程创建的，只按这一个 pid 探活/搜窗口会立刻判定"目标已
// 退出"直接返回，从不给交接后的真实 GUI 进程 resize（Codex review 指出）。
// 存活判断放宽成"这个 pid 本身还在，或者它所在的进程组还有成员活着"；窗口
// 搜索放宽成在 pid 本身 + 同组全部成员里找面积最大的那个。
func fitWindow(bin string, pid int, display string, width, height int) {
	stable := 0
	for i := 0; i < fitWindowMaxAttempts; i++ {
		if !processAlive(pid) && !processGroupAlive(pid) {
			return // 目标（及其进程组）已经退出，别再白等
		}
		id, curW, curH, ok := largestWindowForProcessGroup(bin, pid, display)
		if !ok {
			stable = 0
			time.Sleep(fitWindowRetryDelay)
			continue
		}
		if curW == width && curH == height {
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

// largestWindowForProcessGroup 在 pid 本身 + 它所在进程组的全部现存成员
// （processGroupMemberPIDs）里各查一次 largestWindowForPID，取面积最大的那个
// ——覆盖 daemonizing 启动器交接后窗口归属于另一个子进程 PID 的情况，同时
// pid 本身仍然纳入搜索范围，不改变非 daemonizing（直接子进程持有窗口）时
// 的行为。
func largestWindowForProcessGroup(bin string, pid int, display string) (id string, width, height int, ok bool) {
	candidates := []int{pid}
	for _, member := range processGroupMemberPIDs(pid) {
		if member != pid {
			candidates = append(candidates, member)
		}
	}
	bestID, bestW, bestH, bestArea := "", 0, 0, -1
	for _, candidate := range candidates {
		wid, w, h, wok := largestWindowForPID(bin, candidate, display)
		if !wok {
			continue
		}
		if area := w * h; area > bestArea {
			bestID, bestW, bestH, bestArea = wid, w, h, area
		}
	}
	return bestID, bestW, bestH, bestID != ""
}

// largestWindowForPID 返回 pid 名下面积最大的窗口 ID（xdotool 认的字符串形式）
// 及其当前宽高——挑赢家的过程本来就要给每个候选窗口测一次尺寸，顺手把赢家
// 那次的测量结果一并返回，调用方（fitWindow）不用为同一个窗口再测一次。
// 一个窗口都找不到时返回 ok=false。
func largestWindowForPID(bin string, pid int, display string) (id string, width, height int, ok bool) {
	searchCmd := exec.Command(bin, "search", "--pid", fmt.Sprint(pid))
	searchCmd.Env = append(os.Environ(), "DISPLAY="+display)
	out, err := searchCmd.Output()
	if err != nil {
		return "", 0, 0, false
	}
	bestID, bestW, bestH, bestArea := "", 0, 0, -1
	for _, candidate := range strings.Fields(string(out)) {
		w, h, sizeOK := windowSize(bin, candidate, display)
		if !sizeOK {
			continue
		}
		if area := w * h; area > bestArea {
			bestID, bestW, bestH, bestArea = candidate, w, h, area
		}
	}
	return bestID, bestW, bestH, bestID != ""
}

// windowSize 用 `xdotool getwindowgeometry --shell` 拿 WIDTH/HEIGHT——shell 变量
// 格式（WINDOW=/X=/Y=/WIDTH=/HEIGHT=/SCREEN=，每行一个）比解析人类可读的
// "Geometry: WxH" 文本更不容易因为 xdotool 版本差异改措辞而碎掉。
func windowSize(bin, id, display string) (width, height int, ok bool) {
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
