// interact.go：交互动词，直连 X11 display（xdotool/import），不经过 appmirrord
// 转发——跟 chrome-cli 直连 CDP 做实际操作是同一个道理，appmirrord 只管生命周期。
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const (
	scrollStepPixels = 40 // 每次 xdotool click 模拟约一格滚轮的像素换算，不追求像素级精确
	maxWaitSeconds   = 30
	// maxScrollClicks：agent 手滑传错一个数量级的 --dx/--dy（比如
	// 1000000000）换算下来是几千万次 click，不像 wait 秒数/appmirrord 那边
	// 的分辨率参数有上限保护，这里之前完全没有——会让 xdotool click --repeat
	// 卡着刷屏刷很久，而不是拿到一个可恢复的校验提示（Codex review 指出）。
	// 100 次已经远超单次滚动手势的常见量级（一屏内容大概几次到十几次），
	// 留了充足余量给"跳到文档末尾"这类大幅滚动，同 maxWaitSeconds 一样用
	// 钳到上限 + 提示而不是硬拒绝，不打断当前这次操作的其余部分。
	maxScrollClicks = 100
)

// 唤醒撞上另一个正在进行中的 launch 请求时的重试预算——appmirrord 那边
// launching 占位标记会挡住并发的第二个 /internal/launch，返回 409（见 app.go
// "已有一个 launch 请求正在处理中，请稍后重试"）。requirements.md 需求 1 验收
// 标准 4 明确写的是"CLI 应该等待唤醒完成后再执行"——这是 CLI 侧的职责，
// appmirrord 服务端只负责挡住重复启动、不负责挂起 HTTP 响应等对方完成（Codex
// review 指出，早期实现只字面意义上处理了"挡住重复启动"，命中这条 409 时
// 直接把错误透传给用户，动词命令直接失败退出，不是"等待"）。预算给到 10 秒，
// 覆盖 ensureXvnc 就绪等待（默认 5s）+ launchGrace（2s）这条慢路径的现实耗时，
// 留出余量。定义成 var 而不是 const，是为了单测能调小，不必真等 10s。
var (
	launchInFlightMaxWait   = 10 * time.Second
	launchInFlightPollDelay = 200 * time.Millisecond
)

// waitTouchInterval：cmdWait 期间周期性重新调用 ensureAlive() 的间隔，必须
// 明显小于 appmirrord 那边 actor.go 的 interactionLeaseMs（5s）——wait 是
// 唯一一个设计上要占用超过几秒的交互动词（最长 maxWaitSeconds=30s），早期
// 实现只在开始时 touch 一次 busy，wait 睡够 5s 保护窗口过期之后，池子满时
// 一次并发 launch 就能把这个正在被 wait 有意保留的目标驱逐掉，等 wait 醒来
// 后续动词（比如 screenshot）看到的是被静默重启、状态全新的进程，不是
// wait 本来要保留的那个状态（Codex review 指出）。周期性重新触达能让
// appmirrord 持续认为这个 session"刚被用过"，不需要 appmirrord 那边为
// wait 这一个动词单独放宽保护窗口——放宽会连带削弱对所有更短动词的驱逐
// 及时性。定义成 var（同 launchInFlightMaxWait）是为了单测能调小。
var waitTouchInterval = 2 * time.Second

// ensureAlive 保证本会话缓存的目标当前在 appmirrord 侧存活。本会话从未 launch
// 过任何目标时直接报错引导（不凭空发明 exec/args，见 design.md 第 3 节）；
// 已经 launch 过但 appmirrord 侧不在运行（如被空闲回收）时，用缓存的 exec/args
// 重新调用一次 launch（幂等）静默唤醒——这就是需求 1"首次操作自动唤醒"。
func ensureAlive() (*cachedTarget, error) {
	cached, err := loadCache()
	if err != nil {
		return nil, err
	}
	if cached == nil {
		return nil, fmt.Errorf("本会话还没有 launch 过任何目标，先调用 computer launch --exec <path> [-- ARG...]")
	}
	// 用缓存里最初 launch 时的 cwd，不是当前这条交互命令自己的 cwd（见
	// cachedTarget.Cwd 头注释）——appmirrord 把 cwd 算进"是不是同一次
	// launch"的判据，带错 cwd 会被当成一次新 launch，把正在跑的目标收掉。
	req := launchRequest{SessionID: sessionID, Exec: cached.Exec, Args: cached.Args, Width: cached.Width, Height: cached.Height, Cwd: cached.Cwd}
	deadline := time.Now().Add(launchInFlightMaxWait)
	var resp *launchResponse
	for {
		resp, err = callLaunch(req)
		if err == nil {
			break
		}
		// 只重试服务端标记为 retryable 的错误（比如"正在处理中"——它是唯一
		// 保证会自己收敛的情况，第一个请求跑完就会释放占位标记）；"已有其他
		// 目标在运行"这类真实业务冲突不会随时间自愈，重试只是在浪费这份
		// 预算，应该立刻如实报错。判断依据是服务端返回的结构化 Code/
		// Retryable 字段，不是对错误文案做字符串匹配——文案随时可能因为
		// 措辞润色而改变，字符串匹配会随之静默失效。
		var apiErr *apiErrorInfo
		retryable := errors.As(err, &apiErr) && apiErr.Retryable
		if !retryable || time.Now().After(deadline) {
			return nil, fmt.Errorf("唤醒目标失败: %w", err)
		}
		time.Sleep(launchInFlightPollDelay)
	}
	if resp.Display != cached.Display || resp.Width != cached.Width || resp.Height != cached.Height {
		cached.Display, cached.Width, cached.Height = resp.Display, resp.Width, resp.Height
		_ = saveCache(*cached)
	}
	return cached, nil
}

func checkBounds(t *cachedTarget, x, y int) error {
	if x < 0 || y < 0 || x >= t.Width || y >= t.Height {
		return fmt.Errorf("坐标越界: (%d,%d) 超出当前分辨率 %dx%d", x, y, t.Width, t.Height)
	}
	return nil
}

func runXdotool(display string, args ...string) error {
	bin := envOr("APPMIRRORD_XDOTOOL_BIN", "xdotool")
	cmd := exec.Command(bin, args...)
	cmd.Env = append(os.Environ(), "DISPLAY="+display)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func xdotoolButton(name string) (int, error) {
	switch name {
	case "left":
		return 1, nil
	case "middle":
		return 2, nil
	case "right":
		return 3, nil
	default:
		return 0, fmt.Errorf("未知按钮: %s（支持 left/right/middle）", name)
	}
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

func cmdScreenshot(args []string) int {
	fs := flag.NewFlagSet("screenshot", flag.ContinueOnError)
	out := fs.String("o", "", "输出文件路径（默认 /tmp 下自动命名）")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	t, err := ensureAlive()
	if err != nil {
		die(err.Error())
		return 1
	}
	path := *out
	if path == "" {
		path = fmt.Sprintf("/tmp/blade-computer-screenshot%s-%d.png", sessionSuffix(), time.Now().UnixNano())
	}
	importBin := envOr("APPMIRRORD_IMPORT_BIN", "import")
	cmd := exec.Command(importBin, "-window", "root", "-display", t.Display, path)
	if combined, err := cmd.CombinedOutput(); err != nil {
		die(fmt.Sprintf("截图失败: %v: %s", err, strings.TrimSpace(string(combined))))
		return 1
	}
	fmt.Printf("截图已保存: %s（%dx%d，供坐标换算）\n", path, t.Width, t.Height)
	return 0
}

func cmdClick(args []string) int {
	fs := flag.NewFlagSet("click", flag.ContinueOnError)
	x := fs.Int("x", -1, "像素 x 坐标")
	y := fs.Int("y", -1, "像素 y 坐标")
	button := fs.String("button", "left", "left|right|middle")
	double := fs.Bool("double", false, "双击")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *x < 0 || *y < 0 {
		die("click 需要 --x 与 --y")
		return 1
	}
	t, err := ensureAlive()
	if err != nil {
		die(err.Error())
		return 1
	}
	if err := checkBounds(t, *x, *y); err != nil {
		die(err.Error())
		return 1
	}
	btnNum, err := xdotoolButton(*button)
	if err != nil {
		die(err.Error())
		return 1
	}
	clickArgs := []string{"mousemove", "--sync", fmt.Sprint(*x), fmt.Sprint(*y), "click"}
	if *double {
		clickArgs = append(clickArgs, "--repeat", "2", "--delay", "100")
	}
	clickArgs = append(clickArgs, fmt.Sprint(btnNum))
	if err := runXdotool(t.Display, clickArgs...); err != nil {
		die(fmt.Sprintf("点击失败: %v", err))
		return 1
	}
	fmt.Println("已点击，用 screenshot 确认结果")
	return 0
}

func cmdType(args []string) int {
	fs := flag.NewFlagSet("type", flag.ContinueOnError)
	text := fs.String("text", "", "要输入的文本")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *text == "" {
		die("type 需要 --text")
		return 1
	}
	t, err := ensureAlive()
	if err != nil {
		die(err.Error())
		return 1
	}
	if err := runXdotool(t.Display, "type", "--", *text); err != nil {
		die(fmt.Sprintf("输入失败: %v", err))
		return 1
	}
	fmt.Println("已输入，用 screenshot 确认结果")
	return 0
}

func cmdKey(args []string) int {
	if len(args) == 0 {
		die("key 需要一个按键参数，如 ctrl+s")
		return 1
	}
	t, err := ensureAlive()
	if err != nil {
		die(err.Error())
		return 1
	}
	if err := runXdotool(t.Display, "key", "--", args[0]); err != nil {
		die(fmt.Sprintf("按键失败: %v", err))
		return 1
	}
	fmt.Println("已按键，用 screenshot 确认结果")
	return 0
}

func cmdScroll(args []string) int {
	fs := flag.NewFlagSet("scroll", flag.ContinueOnError)
	dx := fs.Int("dx", 0, "水平滚动像素量，正负表示方向")
	dy := fs.Int("dy", 0, "垂直滚动像素量，正负表示方向")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *dx == 0 && *dy == 0 {
		die("scroll 需要 --dx 或 --dy 至少一个非零值")
		return 1
	}
	t, err := ensureAlive()
	if err != nil {
		die(err.Error())
		return 1
	}
	if *dy != 0 {
		btn := 4 // 上
		if *dy > 0 {
			btn = 5 // 下
		}
		clicks := scrollClicksFor(*dy, "dy")
		if err := runXdotool(t.Display, "click", "--repeat", fmt.Sprint(clicks), fmt.Sprint(btn)); err != nil {
			die(fmt.Sprintf("垂直滚动失败: %v", err))
			return 1
		}
	}
	if *dx != 0 {
		btn := 6 // 左
		if *dx > 0 {
			btn = 7 // 右
		}
		clicks := scrollClicksFor(*dx, "dx")
		if err := runXdotool(t.Display, "click", "--repeat", fmt.Sprint(clicks), fmt.Sprint(btn)); err != nil {
			die(fmt.Sprintf("水平滚动失败: %v", err))
			return 1
		}
	}
	fmt.Println("已滚动，用 screenshot 确认结果")
	return 0
}

// scrollClicksFor 把像素量换算成 xdotool click --repeat 的次数，钳到
// [1, maxScrollClicks] 区间——不到一格的滚动至少模拟一次，避免"传了非零值
// 却什么都没发生"；超过上限的钳到上限并提示，同 cmdWait 的 maxWaitSeconds
// 钳值风格一致（见 maxScrollClicks 头注释）。flagName 只用于提示文案，帮
// 调用方定位到底是 --dx 还是 --dy 传大了。
func scrollClicksFor(delta int, flagName string) int {
	clicks := abs(delta) / scrollStepPixels
	if clicks < 1 {
		clicks = 1
	}
	if clicks > maxScrollClicks {
		clicks = maxScrollClicks
		fmt.Fprintf(os.Stderr, "computer: scroll --%s 换算出的滚动量超过上限，已钳到 %d 次\n", flagName, maxScrollClicks)
	}
	return clicks
}

func cmdDrag(args []string) int {
	fs := flag.NewFlagSet("drag", flag.ContinueOnError)
	fromX := fs.Int("from-x", -1, "")
	fromY := fs.Int("from-y", -1, "")
	toX := fs.Int("to-x", -1, "")
	toY := fs.Int("to-y", -1, "")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *fromX < 0 || *fromY < 0 || *toX < 0 || *toY < 0 {
		die("drag 需要 --from-x --from-y --to-x --to-y")
		return 1
	}
	t, err := ensureAlive()
	if err != nil {
		die(err.Error())
		return 1
	}
	if err := checkBounds(t, *fromX, *fromY); err != nil {
		die(err.Error())
		return 1
	}
	if err := checkBounds(t, *toX, *toY); err != nil {
		die(err.Error())
		return 1
	}
	steps := [][]string{
		{"mousemove", "--sync", fmt.Sprint(*fromX), fmt.Sprint(*fromY)},
		{"mousedown", "1"},
		{"mousemove", "--sync", fmt.Sprint(*toX), fmt.Sprint(*toY)},
		{"mouseup", "1"},
	}
	for _, s := range steps {
		if err := runXdotool(t.Display, s...); err != nil {
			die(fmt.Sprintf("拖动失败: %v", err))
			return 1
		}
	}
	fmt.Println("已拖动，用 screenshot 确认结果")
	return 0
}

func cmdWait(args []string) int {
	if len(args) == 0 {
		die("wait 需要一个秒数参数")
		return 1
	}
	secs, err := strconv.ParseFloat(args[0], 64)
	if err != nil || secs < 0 {
		die("wait 参数必须是非负数字（秒）")
		return 1
	}
	if secs > maxWaitSeconds {
		secs = maxWaitSeconds
		fmt.Fprintf(os.Stderr, "computer: wait 超过上限，已钳到 %d 秒\n", maxWaitSeconds)
	}
	// wait 被文档列为"交互动词"之一，参与首次调用自动唤醒（见 main.go 帮助
	// 文本）——常见用法是 `computer launch ... && computer wait 3 && computer
	// screenshot`，用这几秒等目标应用完成渲染/初始化再截图。早期实现这里
	// 只是单纯睡，完全不理会 appmirrord：如果目标已经被空闲回收，这几秒全部
	// 浪费在"什么都没在跑"的空等上，等睡完之后下一条动词命令（比如
	// screenshot）才会触发自动唤醒——本该用来让应用稳定下来的延迟，应用根本
	// 没机会真正利用（Codex review 指出）。先唤醒再等，跟其它交互动词保持
	// 一致的行为。
	if _, err := ensureAlive(); err != nil {
		die(err.Error())
		return 1
	}
	// 分段睡、每段之间重新 ensureAlive()，不是一次性睡完——见
	// waitTouchInterval 头注释：wait 最长能睡 30s，appmirrord 那边的驱逐
	// 保护窗口只有 5s，光靠进来时那一次 touch 盖不住整个等待期。
	// ensureAlive() 幂等命中时只是内存比较（见 sessionState.rawExec 头
	// 注释），不会重新校验 exec、不会有额外开销。
	remaining := time.Duration(secs * float64(time.Second))
	for remaining > 0 {
		step := waitTouchInterval
		if step > remaining {
			step = remaining
		}
		time.Sleep(step)
		remaining -= step
		if remaining <= 0 {
			break
		}
		if _, err := ensureAlive(); err != nil {
			die(err.Error())
			return 1
		}
	}
	return 0
}
