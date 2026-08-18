package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// writeGeometryStub 生成一个有状态的假 xdotool：
//   - search --pid 返回固定的窗口 id 列表；
//   - getwindowgeometry --shell <id> 默认按 initialSizes 回应，一旦对某个 id 执行过
//     windowsize，之后该 id 的 getwindowgeometry 会如实返回被 resize 后的新尺寸——
//     用状态目录模拟"resize 真的会改变后续查询结果"，这样才能测出 fitWindow
//     "resize 后还要连续几轮确认稳定"这条新逻辑，纯静态桩测不出这个行为。
//   - windowmove/windowsize 调用原样记录到 log，供断言调用顺序/次数。
func writeGeometryStub(
	t *testing.T, log string, windowIDs []string, initialSizes map[string][2]int,
) (stub, stateDir string) {
	t.Helper()
	root := t.TempDir()
	stateDir = filepath.Join(root, "state")
	if err := os.Mkdir(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	stub = filepath.Join(root, "stub-xdotool-geometry.sh")

	var script strings.Builder
	script.WriteString("#!/bin/sh\n")
	script.WriteString("echo \"$@\" >> \"" + log + "\"\n")
	script.WriteString("STATE_DIR=\"" + stateDir + "\"\n")
	script.WriteString("case \"$1\" in\n")
	script.WriteString("  search)\n")
	for _, id := range windowIDs {
		script.WriteString("    echo \"" + id + "\"\n")
	}
	script.WriteString("    ;;\n")
	script.WriteString("  getwindowgeometry)\n")
	script.WriteString("    id=\"$3\"\n")
	script.WriteString("    if [ -f \"$STATE_DIR/$id\" ]; then\n")
	script.WriteString("      cat \"$STATE_DIR/$id\"\n")
	script.WriteString("    else\n")
	first := true
	for id, wh := range initialSizes {
		branch := "if"
		if !first {
			branch = "elif"
		}
		first = false
		script.WriteString("      " + branch + " [ \"$id\" = \"" + id + "\" ]; then\n")
		script.WriteString("        echo \"WIDTH=" + itoa(wh[0]) + "\"\n")
		script.WriteString("        echo \"HEIGHT=" + itoa(wh[1]) + "\"\n")
	}
	if !first {
		script.WriteString("      fi\n")
	}
	script.WriteString("    fi\n")
	script.WriteString("    ;;\n")
	script.WriteString("  windowsize)\n")
	script.WriteString("    id=\"$2\"; w=\"$3\"; h=\"$4\"\n")
	script.WriteString("    echo \"WIDTH=$w\" > \"$STATE_DIR/$id\"\n")
	script.WriteString("    echo \"HEIGHT=$h\" >> \"$STATE_DIR/$id\"\n")
	script.WriteString("    ;;\n")
	script.WriteString("esac\n")
	script.WriteString("exit 0\n")

	writeExecutable(t, stub, script.String())
	return stub, stateDir
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func TestLargestWindowForPIDPicksBiggerArea(t *testing.T) {
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	// 一个 200x80 的小提示窗口 + 一个 800x600 的主窗口——面积上后者远大于前者。
	stub, _ := writeGeometryStub(t, log, []string{"100", "200"}, map[string][2]int{
		"100": {200, 80},
		"200": {800, 600},
	})

	id, ok := largestWindowForPID(stub, 12345)
	if !ok {
		t.Fatal("应该找到窗口")
	}
	if id != "200" {
		t.Fatalf("应该选中面积更大的窗口 200（800x600 > 200x80），实际选中 %q", id)
	}
}

func TestLargestWindowForPIDNoWindows(t *testing.T) {
	root := t.TempDir()
	stub := filepath.Join(root, "stub-xdotool-empty.sh")
	writeExecutable(t, stub, "#!/bin/sh\nexit 0\n") // search 不输出任何窗口 id

	_, ok := largestWindowForPID(stub, 12345)
	if ok {
		t.Fatal("没有窗口时应该返回 ok=false")
	}
}

func TestFitWindowOnlyResizesTheLargestWindow(t *testing.T) {
	// 真实复现过的 bug：早期实现对 search --pid 匹配到的所有窗口发同一条
	// windowmove/windowsize 链式命令，把一个小提示窗口也撑成了目标分辨率，
	// 真正的主窗口反而没处理成功。这条测试验证修复后只精确处理面积最大的
	// 那一个窗口，不碰其余的；用有状态桩，resize 后 geometry 真的变成目标
	// 尺寸，fitWindow 应该在连续确认稳定后返回。
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	stub, _ := writeGeometryStub(t, log, []string{"100", "200"}, map[string][2]int{
		"100": {200, 80},
		"200": {800, 600},
	})

	done := make(chan struct{})
	go func() {
		fitWindow(stub, os.Getpid(), 1920, 1080) // os.Getpid()：processAlive 检查用，测试进程自己必然存活
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在窗口尺寸稳定后及时返回，而不是跑满整个预算")
	}

	content, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	logStr := string(content)
	if !strings.Contains(logStr, "windowmove 200 0 0") {
		t.Fatalf("应该 windowmove 面积更大的窗口 200，日志：%s", logStr)
	}
	if !strings.Contains(logStr, "windowsize 200 1920 1080") {
		t.Fatalf("应该 windowsize 面积更大的窗口 200，日志：%s", logStr)
	}
	if strings.Contains(logStr, "windowmove 100 ") || strings.Contains(logStr, "windowsize 100 ") {
		t.Fatalf("不应该对较小的提示窗口 100 做 resize，日志：%s", logStr)
	}
}

func TestFitWindowKeepsRealigningIfAppResetsSizeAfterFirstSuccess(t *testing.T) {
	// 真实复现过的二次竞态：第一次 windowsize 命令返回成功，但应用自己的初始化
	// 逻辑随后又把窗口尺寸改回了默认值——早期实现"resize 命令一返回 nil 就收工"
	// 完全没扛住这种情况。这条测试模拟"resize 生效一轮后又被自动重置回旧尺寸"，
	// 验证 fitWindow 会重新对齐，不会因为第一次看起来成功了就提前放弃。
	root := t.TempDir()
	log := filepath.Join(root, "xdotool.log")
	stub, stateDir := writeGeometryStub(t, log, []string{"200"}, map[string][2]int{
		"200": {800, 600},
	})

	// 包一层：第 1 次 windowsize 调用后，紧接着模拟"应用把它自己改回 800x600"
	// （直接覆盖状态文件，路径必须是 writeGeometryStub 实际用的 stateDir——
	// 早期版本这里手滑拼了外层 root 下一个不存在的 state/ 目录，回滚静默失败，
	// 测试看似通过但根本没测到"重新对齐"这条路径，改用返回值而不是手拼路径）。
	// 第 2 次以后的 windowsize 才真正让它稳定在目标尺寸。
	wrapper := filepath.Join(root, "wrapper.sh")
	writeExecutable(t, wrapper, `#!/bin/sh
COUNT_FILE="`+root+`/resize_count"
if [ "$1" = "windowsize" ]; then
  n=$(cat "$COUNT_FILE" 2>/dev/null || echo 0)
  n=$((n+1))
  echo "$n" > "$COUNT_FILE"
fi
`+stub+` "$@"
if [ "$1" = "windowsize" ] && [ "$n" = "1" ]; then
  sleep 0.1
  echo "WIDTH=800" > "`+stateDir+`/$2"
  echo "HEIGHT=600" >> "`+stateDir+`/$2"
fi
exit 0
`)

	done := make(chan struct{})
	go func() {
		fitWindow(wrapper, os.Getpid(), 1920, 1080)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在重新对齐后收敛返回，而不是卡住")
	}

	content, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	resizeCount := strings.Count(string(content), "windowsize 200 1920 1080")
	if resizeCount < 2 {
		t.Fatalf("应用把窗口改回去后，fitWindow 应该重新 resize 至少一次，实际只 resize 了 %d 次，日志：%s", resizeCount, content)
	}
}

func TestFitWindowGivesUpWhenNoWindowEverAppears(t *testing.T) {
	// search 永远查不到窗口（比如目标应用启动失败、从未创建任何窗口）时，
	// fitWindow 应该在重试耗尽后老老实实返回，不能卡死或 panic——它是
	// best-effort，失败不影响 launch 本身成功。
	root := t.TempDir()
	stub := filepath.Join(root, "stub-xdotool-never.sh")
	writeExecutable(t, stub, "#!/bin/sh\nexit 0\n")

	done := make(chan struct{})
	go func() {
		fitWindow(stub, os.Getpid(), 1920, 1080)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(fitWindowMaxAttempts*fitWindowRetryDelay + 5*time.Second):
		t.Fatal("fitWindow 应该在重试耗尽后返回，而不是卡住")
	}
}
