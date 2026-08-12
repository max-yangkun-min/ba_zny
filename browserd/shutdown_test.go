package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// spawnFakeChrome 起一个进程，其 /proc/<pid>/cmdline 里带一个可控的
// --remote-debugging-port=N 参数（借 shebang 脚本：内核执行时把解释器 + 脚本路径
// + 参数原样塞进 cmdline，脚本体本身忽略这些参数，只管睡到被杀）——用来在不需要
// 真实 Chrome 的情况下测 findOrphanedChromePid 的 cmdline 校验逻辑。
//
// cmd.Start() 只保证 fork 已经发生，不保证子进程的 execve() 已经完成——
// /proc/<pid>/cmdline 在这个过渡窗口内可能还没被内核更新成 exec 后的内容。
// 本地机器上这个窗口通常短到测不出来，CI runner 资源更紧张时会被偶尔撞上
// （CI 上间歇性复现过 findOrphanedChromePid() 读到不匹配的 cmdline、误判成
// "认领失败"）。返回前轮询到 cmdline 里真的出现预期参数，消除这个过渡态。
func spawnFakeChrome(t *testing.T, port int) *os.Process {
	t.Helper()
	script := filepath.Join(t.TempDir(), "fake-chrome.sh")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nsleep 100\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	arg := fmt.Sprintf("--remote-debugging-port=%d", port)
	cmd := exec.Command(script, arg)
	// 自成进程组，跟 launchChrome() 里真实拉起 Chrome 的方式一致（pid == pgid）。
	// killChromeGroup 直接用 -pid 当进程组杀，假进程不设这个的话会继承测试
	// 进程自己的进程组，杀不掉目标、还可能误伤跑测试的进程本身。
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", cmd.Process.Pid))
		if err == nil && strings.Contains(string(b), arg) {
			return cmd.Process
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待 fake chrome (pid=%d) 的 cmdline 就绪超时", cmd.Process.Pid)
	return cmd.Process
}

func TestFindOrphanedChromePidVerifiesCmdline(t *testing.T) {
	old := chromePidFile
	oldCDPBase := CDPBase
	t.Cleanup(func() { chromePidFile = old; CDPBase = oldCDPBase })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	CDPBase = "http://127.0.0.1:9222"

	proc := spawnFakeChrome(t, 9222)
	writeChromePidFile(proc.Pid)

	got := findOrphanedChromePid()
	if got != proc.Pid {
		t.Fatalf("findOrphanedChromePid() = %d, want %d（cmdline 里端口对得上应该认领）", got, proc.Pid)
	}
}

func TestFindOrphanedChromePidRejectsPortMismatch(t *testing.T) {
	old := chromePidFile
	oldCDPBase := CDPBase
	t.Cleanup(func() { chromePidFile = old; CDPBase = oldCDPBase })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	CDPBase = "http://127.0.0.1:9222"

	// 落盘的 pid 对应的进程 cmdline 里是别的端口——防止 pid 被系统回收复用给
	// 无关进程后，Shutdown() 稀里糊涂杀掉一个不相干的进程。
	proc := spawnFakeChrome(t, 9999)
	writeChromePidFile(proc.Pid)

	if got := findOrphanedChromePid(); got != 0 {
		t.Fatalf("端口对不上应该拒绝认领，got pid=%d", got)
	}
}

// TestFindOrphanedChromePidRecoversDespiteCDPOverride 复现了 Codex review 抓到的
// 真实 bug：之前只要设了 BLADE_CHROME_CDP 就无条件放弃孤儿恢复，理由是"这种情况
// 下 Chrome 归属外部、生命周期不归我们管"——但这个 env 只是让 CDPBase/cdpPort()
// 指到一个自定义端口，不代表 Chrome 一定是外部启动的；有些沙盒场景会用它给
// browserd 自己拉起的 Chrome 指定非默认端口。旧逻辑会导致 browserd 重启后再也
// 找不回自己拉起的孤儿，chrome shutdown 报 wasRunning=false，进程永久泄漏。
// pid 文件只在 launchChrome() 里写，真正外部的 Chrome 不会出现在里面，pid+
// cmdline 校验本身就够安全，不需要再靠"是否设了这个 env"这种粗粒度启发式。
func TestFindOrphanedChromePidRecoversDespiteCDPOverride(t *testing.T) {
	old := chromePidFile
	oldCDPBase := CDPBase
	t.Cleanup(func() { chromePidFile = old; CDPBase = oldCDPBase })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	CDPBase = "http://127.0.0.1:9222"
	t.Setenv("BLADE_CHROME_CDP", "http://127.0.0.1:9222")

	proc := spawnFakeChrome(t, 9222)
	writeChromePidFile(proc.Pid)

	if got := findOrphanedChromePid(); got != proc.Pid {
		t.Fatalf("BLADE_CHROME_CDP 只是自定义端口，pid 文件里记的仍是 browserd 自己拉起的"+
			"进程，应该能找回，got=%d want=%d", got, proc.Pid)
	}
}

func TestFindOrphanedChromePidMissingFile(t *testing.T) {
	old := chromePidFile
	t.Cleanup(func() { chromePidFile = old })
	chromePidFile = filepath.Join(t.TempDir(), "does-not-exist.pid")

	if got := findOrphanedChromePid(); got != 0 {
		t.Fatalf("pid 文件不存在时应返回 0，got=%d", got)
	}
}

func TestFindOrphanedChromePidGarbageContent(t *testing.T) {
	old := chromePidFile
	t.Cleanup(func() { chromePidFile = old })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	if err := os.WriteFile(chromePidFile, []byte("not-a-pid"), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := findOrphanedChromePid(); got != 0 {
		t.Fatalf("非法内容应返回 0，got=%d", got)
	}
}

// TestShutdownResetsLaunchCooldown 复现了实测踩到的真实 bug：Shutdown() 真的
// 杀掉 Chrome 时如果不清空 lastLaunch，紧跟着（12 秒防抖窗口内）的下一次
// ensureChrome() 会以为"上次拉起还没起来、正在等"，白等最多 3 秒再报"启动中"
// 而不是真的重新拉起——跟 ShutdownHandler 自己承诺的"下次任何操作会自动重新
// 拉起"矛盾。
func TestShutdownResetsLaunchCooldown(t *testing.T) {
	old := chromePidFile
	oldCDPBase := CDPBase
	oldLastLaunch := lastLaunch
	t.Cleanup(func() { chromePidFile = old; CDPBase = oldCDPBase; lastLaunch = oldLastLaunch })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")
	// CDP 端点指向一个不会真的响应 Browser.close 的假地址（不是真实系统里可能被
	// 别的进程占用的 9222）：Shutdown() 现在会先尝试 CDP 优雅关闭，这里验证的是
	// "优雅关闭走不通、回退 SIGKILL" 这条路径，不该依赖宿主机上真实的 CDP 端口。
	// findOrphanedChromePid 按 cdpPort()（从 CDPBase 解析）校验 pid 文件里记的
	// 进程 cmdline，所以假 chrome 也要用同一个端口拉起，两边才能对上。
	CDPBase = fakeCDPUnreachable(t)

	proc := spawnFakeChrome(t, cdpPort())
	writeChromePidFile(proc.Pid)
	lastLaunch = time.Now() // 模拟"刚拉起，还在 12 秒防抖窗口内"

	if !Shutdown() {
		t.Fatal("应该找到并关掉孤儿 Chrome")
	}
	if !lastLaunch.IsZero() {
		t.Fatalf("Shutdown() 真的杀掉 Chrome 后应该清零 lastLaunch，got %v", lastLaunch)
	}
}

// TestShutdownBoundedWhenCDPWedged 复现了 Codex review 抓到的真实 bug：Chrome
// 活着但 CDP 完全不应答（不是连接被拒，是 accept 了却不回包）时，withBrowser
// 内部 cdpHTTP/cdpDialer/call() 各自的超时叠起来最长能到 15s 以上，而 chrome-cli
// 的 shutdown_verb 只给 /shutdown 响应等 10s（见 chrome-cli/chrome）——如果
// Shutdown() 自己先把这 10s 耗光，chrome-cli 会先超时报"浏览器服务不可达"，
// 但 browserd 其实还在正常关闭，agent 会看到一次名不副实的失败。
// Shutdown() 必须在 browserCloseBudget（4s，明显小于那个 10s）内放弃优雅关闭、
// 转向 SIGKILL，不能被 CDP 卡死拖着不放。
func TestShutdownBoundedWhenCDPWedged(t *testing.T) {
	old := chromePidFile
	oldCDPBase := CDPBase
	t.Cleanup(func() { chromePidFile = old; CDPBase = oldCDPBase })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")

	// 假 CDP：accept 连接但永远不回包，模拟"活着但卡死"，而不是连接被拒绝
	// （fakeCDPUnreachable 测的是后者，两种失效模式对 withBrowser 的耗时影响
	// 完全不同：拒绝是毫秒级快速失败，卡死才会真的把内部超时吃满）。
	//
	// t.Cleanup 按后注册先执行：必须先解除 handler 的阻塞、让在途请求能收尾，
	// srv.Close() 才不会自己卡死在等这个永远不回包的请求上——所以 close(block)
	// 要后于 srv.Close 注册。
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		<-block // 一直不回包，直到测试清理时关掉
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(block) })
	CDPBase = srv.URL

	proc := spawnFakeChrome(t, cdpPort())
	writeChromePidFile(proc.Pid)

	start := time.Now()
	if !Shutdown() {
		t.Fatal("应该找到并关掉孤儿 Chrome")
	}
	elapsed := time.Since(start)
	// 留够调度抖动的余量，但必须明显小于 chrome-cli shutdown_verb 的 10s 客户端超时。
	if elapsed > 8*time.Second {
		t.Fatalf("CDP 卡死时 Shutdown() 耗时 %v，超出 chrome-cli 的 10s 客户端超时留的安全余量", elapsed)
	}
}

// TestShutdownClearsOwnershipBeforeAttemptingClose 复现了 Codex review 抓到的真实
// bug：owned 分支如果在真正着手关闭（不管最终走优雅关闭还是回退 SIGKILL）之前不先
// 清空包变量 chrome，SIGKILL 兜底发出后 reapChildren() 的 Wait4 几乎立刻能收到这个
// 进程的退出状态，把这次主动关闭误判成 OOM killer 干的——wasOOMKilled 只看
// Signaled()+SIGKILL，分不清这个信号是我们自己发的还是内核 OOM killer 发的，于是
// 触发 8 秒退避，紧跟着的下一条浏览器命令会被 ensureChrome() 拒绝，报一句名不副实
// 的"疑似刚因内存不足被杀死"。
//
// 不依赖真实 SIGKILL 之后 reapChildren 的 Wait4 调度时序——那部分是内核信号投递
// 快、还是 Shutdown() 自己接下来两行 Go 代码执行快，本质是概率性的，在真实环境里
// 会不会被撞上不等于测试里能不能稳定复现。改成直接观测不变量本身：CDP 优雅关闭
// 请求发出的那一刻（无论后面走不走得通，这一步在 SIGKILL 之前一定会先跑），chrome
// 包变量必须已经是 nil。
func TestShutdownClearsOwnershipBeforeAttemptingClose(t *testing.T) {
	oldCDPBase, oldPidFile := CDPBase, chromePidFile
	t.Cleanup(func() { CDPBase = oldCDPBase; chromePidFile = oldPidFile })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")

	seenChromeNilBeforeClose := make(chan bool, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		procMu.Lock()
		isNil := chrome == nil
		procMu.Unlock()
		select {
		case seenChromeNilBeforeClose <- isNil:
		default:
		}
		// 逼 withBrowser/call 失败，好让 closeBrowserGracefully 回退到 SIGKILL——
		// 只是为了走到 killChromeGroup 那条路径，这个 handler 本身在两条路径下
		// （优雅关闭走通与否）都会被调到，不影响上面观测到的时机。
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("not json"))
	}))
	t.Cleanup(srv.Close)
	CDPBase = srv.URL

	proc := spawnFakeChrome(t, cdpPort())
	procMu.Lock()
	chrome = &exec.Cmd{Process: proc}
	chromePgid = proc.Pid
	procMu.Unlock()
	t.Cleanup(func() {
		procMu.Lock()
		chrome = nil
		chromePgid = 0
		procMu.Unlock()
	})

	if !Shutdown() {
		t.Fatal("应该找到并关掉 owned Chrome")
	}

	select {
	case isNil := <-seenChromeNilBeforeClose:
		if !isNil {
			t.Fatal("Shutdown() 发起 CDP 优雅关闭尝试时 chrome 包变量还没清空——必须在真正" +
				"着手关闭（含回退的 SIGKILL）之前先清掉，否则 reapChildren 会把这次主动" +
				"关闭误判成 OOM")
		}
	default:
		t.Fatal("没有观测到任何一次 CDP 请求，测试没有真的走到 closeBrowserGracefully")
	}
}

func TestWriteAndClearChromePidFile(t *testing.T) {
	old := chromePidFile
	t.Cleanup(func() { chromePidFile = old })
	chromePidFile = filepath.Join(t.TempDir(), "chrome.pid")

	writeChromePidFile(12345)
	b, err := os.ReadFile(chromePidFile)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := strconv.Atoi(string(b)); got != 12345 {
		t.Fatalf("落盘内容 = %q, want 12345", b)
	}

	clearChromePidFile()
	if _, err := os.Stat(chromePidFile); !os.IsNotExist(err) {
		t.Fatal("clearChromePidFile 后文件应该被删掉")
	}
}
