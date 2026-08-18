// interact.go：交互动词，直连 X11 display（xdotool/import），不经过 appmirrord
// 转发——跟 chrome-cli 直连 CDP 做实际操作是同一个道理，appmirrord 只管生命周期。
package main

import (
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
)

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
	resp, err := callLaunch(launchRequest{Exec: cached.Exec, Args: cached.Args, Width: cached.Width, Height: cached.Height})
	if err != nil {
		return nil, fmt.Errorf("唤醒目标失败: %w", err)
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
		clicks := abs(*dy) / scrollStepPixels
		if clicks < 1 {
			clicks = 1
		}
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
		clicks := abs(*dx) / scrollStepPixels
		if clicks < 1 {
			clicks = 1
		}
		if err := runXdotool(t.Display, "click", "--repeat", fmt.Sprint(clicks), fmt.Sprint(btn)); err != nil {
			die(fmt.Sprintf("水平滚动失败: %v", err))
			return 1
		}
	}
	fmt.Println("已滚动，用 screenshot 确认结果")
	return 0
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
	time.Sleep(time.Duration(secs * float64(time.Second)))
	return 0
}
