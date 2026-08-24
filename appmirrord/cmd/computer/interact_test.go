package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func seedCacheForEnsureAlive(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("BLADE_COMPUTER_CACHE", filepath.Join(dir, "cache.json"))
	if err := saveCache(cachedTarget{
		Exec: "/opt/apps/foo/bin/foo", Display: ":99", Width: 800, Height: 600,
	}); err != nil {
		t.Fatal(err)
	}
}

func pointAtFakeAppmirrord(t *testing.T, handler http.HandlerFunc) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	orig := appmirrordBase
	appmirrordBase = server.URL
	t.Cleanup(func() { appmirrordBase = orig })
}

// TestEnsureAliveRetriesWhileLaunchInFlight 真实存在的坑（Codex review 指出，
// requirements.md 需求 1 验收标准 4）：另一个动词命令正在唤醒同一个目标时，
// appmirrord 用 launching 占位标记挡住并发的第二个 /internal/launch、返回
// 409"正在处理中"——早期实现的 CLI 收到这个 409 直接把错误透传给用户，
// 动词命令直接失败退出，而规范明确要求"CLI 应该等待唤醒完成后再执行"。验证
// ensureAlive 在收到"正在处理中"时会重试，等第一个 launch 真正跑完（这里用
// 假的 appmirrord 模拟：前两次返回 409，第三次成功）之后才返回成功。
func TestEnsureAliveRetriesWhileLaunchInFlight(t *testing.T) {
	seedCacheForEnsureAlive(t)
	origPollDelay := launchInFlightPollDelay
	launchInFlightPollDelay = 10 * time.Millisecond
	t.Cleanup(func() { launchInFlightPollDelay = origPollDelay })

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt32(&callCount, 1)
		if n < 3 {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": apiErrorInfo{Message: "已有一个 launch 请求正在处理中，请稍后重试", Code: "launch_in_progress", Retryable: true},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": launchResponse{Display: ":99", Width: 800, Height: 600},
		})
	})

	cached, err := ensureAlive()
	if err != nil {
		t.Fatalf("第一个 launch 跑完之后，ensureAlive 应该重试成功: %v", err)
	}
	if cached == nil {
		t.Fatal("应该返回缓存的目标")
	}
	if got := atomic.LoadInt32(&callCount); got != 3 {
		t.Fatalf("应该重试到第 3 次才成功，实际调用了 %d 次", got)
	}
}

// TestCallLaunchWithRetryFailsFastOnSessionTokenRequiredInsteadOfSpinning
// 真实存在的坑（Codex review 指出，而且是我自己在加重试逻辑时漏想的）：
// session_token_required 虽然服务端标了 Retryable: true，但在同一个
// computer 进程里原地重试对这个错误完全没用——sessionTokenHeader（client.go
// 顶部那个包级变量）是这个进程启动时从环境变量读的一次性快照，Go 进程
// 运行期间环境变量不会自己变，重试 100 次读到的都是同一个空值，appmirrord
// 会一直拒绝到超时，纯粹在空转。验证：命中这个 code 立刻返回错误，不占用
// 重试预算原地空转——一次请求就该结束，不是等到超时。
func TestCallLaunchWithRetryFailsFastOnSessionTokenRequiredInsteadOfSpinning(t *testing.T) {
	origPollDelay := launchInFlightPollDelay
	launchInFlightPollDelay = 10 * time.Millisecond
	t.Cleanup(func() { launchInFlightPollDelay = origPollDelay })

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": apiErrorInfo{
				Message: "session token 缺失或不正确，appmirrord 可能还没来得及为这个会话完成注册",
				Code:    "session_token_required", Retryable: true,
			},
		})
	})

	_, err := callLaunchWithRetry(launchRequest{SessionID: "sess-fresh", Exec: "/opt/apps/foo/bin/foo"}, launchInFlightMaxWait, launchInFlightPollDelay)

	if err == nil {
		t.Fatal("appmirrord 一直返回 session_token_required 时，callLaunchWithRetry 应该报错，不应该假装成功")
	}
	if got := atomic.LoadInt32(&callCount); got != 1 {
		t.Fatalf("session_token_required 不该原地重试（在同一个进程里重试永远不会好），应该只调用 1 次，实际调用了 %d 次", got)
	}
}

// TestCmdLaunchFailsFastOnSessionTokenRequired 上一条测的是 callLaunchWithRetry
// 本身；这里从 cmdLaunch 整条路径确认同样的行为——全新沙盒的第一条命令
// 如果撞上宿主侧还没完成 per-session token 注册的窗口，应该立刻报错退出，
// 提示用新的命令重试，不是在这次调用里死等到超时。
func TestCmdLaunchFailsFastOnSessionTokenRequired(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("BLADE_COMPUTER_CACHE", filepath.Join(dir, "cache.json"))
	origPollDelay := launchInFlightPollDelay
	launchInFlightPollDelay = 10 * time.Millisecond
	t.Cleanup(func() { launchInFlightPollDelay = origPollDelay })

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		w.WriteHeader(http.StatusForbidden)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": apiErrorInfo{
				Message: "session token 缺失或不正确，appmirrord 可能还没来得及为这个会话完成注册",
				Code:    "session_token_required", Retryable: true,
			},
		})
	})

	code := cmdLaunch([]string{"--exec", "/opt/apps/foo/bin/foo"})

	if code == 0 {
		t.Fatal("appmirrord 一直返回 session_token_required 时，cmdLaunch 不应该成功退出")
	}
	if got := atomic.LoadInt32(&callCount); got != 1 {
		t.Fatalf("不该原地重试，应该只调用 1 次就报错退出，实际调用了 %d 次", got)
	}
}

// TestEnsureAliveDoesNotRetryGenuineConflict "并发目标槽位已满"是真实的
// 业务冲突（池子满了、且没有可自动驱逐的候选，见 appmirrord/actor.go
// findEvictionCandidate），不会随时间自己收敛，重试只是在浪费预算——跟
// "正在处理中"必须区分对待，命中这种错误应该立刻如实报错，不能被当成
// 可重试的临时状态吞掉。
//
// 早期版本这里用的例子是"已有其他目标在运行"（target_conflict）——那种
// 场景现在已经不再拒绝，而是自动收掉旧目标换成新的（同一 session 不同
// exec/args 的 launch 不再是"业务冲突"），换成 capacity_exceeded 这个仍然
// 真实存在的不可重试场景。
func TestEnsureAliveDoesNotRetryGenuineConflict(t *testing.T) {
	seedCacheForEnsureAlive(t)

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": apiErrorInfo{
				Message: "已达到并发目标上限(8)，请先关闭其他会话的电脑镜像",
				Code:    "capacity_exceeded",
			},
		})
	})

	start := time.Now()
	_, err := ensureAlive()
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("真实业务冲突不应该被当成可重试的临时状态，应该报错")
	}
	if got := atomic.LoadInt32(&callCount); got != 1 {
		t.Fatalf("真实业务冲突不应该重试，应该只调用一次，实际调用了 %d 次", got)
	}
	if elapsed > time.Second {
		t.Fatalf("不该重试的错误应该立刻返回，不该等，实际耗时 %v", elapsed)
	}
}

// TestEnsureAliveGivesUpAfterMaxWaitOnPersistentInFlight 第一个 launch 如果
// 一直没有跑完（比如卡死），重试也不能无限等下去——超过预算之后应该如实
// 报错退出，不能把用户的动词命令永远挂起。
func TestEnsureAliveGivesUpAfterMaxWaitOnPersistentInFlight(t *testing.T) {
	seedCacheForEnsureAlive(t)
	origMaxWait := launchInFlightMaxWait
	origPollDelay := launchInFlightPollDelay
	launchInFlightMaxWait = 100 * time.Millisecond
	launchInFlightPollDelay = 10 * time.Millisecond
	t.Cleanup(func() {
		launchInFlightMaxWait = origMaxWait
		launchInFlightPollDelay = origPollDelay
	})

	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": apiErrorInfo{Message: "已有一个 launch 请求正在处理中，请稍后重试", Code: "launch_in_progress", Retryable: true},
		})
	})

	if _, err := ensureAlive(); err == nil {
		t.Fatal("第一个 launch 一直没跑完时，超过重试预算之后应该报错，不能无限等下去")
	}
}

// TestEnsureAliveDoesNotRetryOnNonRetryableCapacityExceeded 负向用例：
// capacity_exceeded 明确是不可重试的（不会随时间自愈，需要人工/其它 session
// 让出容量），跟 launch_in_progress 必须区分对待——命中它应该立刻报错，
// 不能被当成可重试的临时状态吞掉。
func TestEnsureAliveDoesNotRetryOnNonRetryableCapacityExceeded(t *testing.T) {
	seedCacheForEnsureAlive(t)

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": apiErrorInfo{Message: "已达到并发目标上限(4)，请先关闭其他会话的电脑镜像", Code: "capacity_exceeded"},
		})
	})

	start := time.Now()
	_, err := ensureAlive()
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("capacity_exceeded 不可重试，应该报错")
	}
	if got := atomic.LoadInt32(&callCount); got != 1 {
		t.Fatalf("不可重试的错误应该只调用一次，实际调用了 %d 次", got)
	}
	if elapsed > time.Second {
		t.Fatalf("不该重试的错误应该立刻返回，实际耗时 %v", elapsed)
	}
}

// TestCmdWaitWakesCachedTargetBeforeSleeping 真实存在的坑（Codex review 指出）：
// wait 被文档列为"交互动词"之一，参与首次调用自动唤醒——常见用法是
// `computer launch ... && computer wait 3 && computer screenshot`，用这几秒
// 等目标应用完成渲染/初始化再截图。早期实现 wait 只是单纯睡，完全不理会
// appmirrord：如果目标已经被空闲回收，这几秒全部浪费在"什么都没在跑"的空等
// 上，等睡完之后下一条动词命令才会触发自动唤醒，本该用来让应用稳定下来的
// 延迟被浪费了。验证 wait 会先唤醒缓存的目标（调用一次 /internal/launch）
// 再睡。
func TestCmdWaitWakesCachedTargetBeforeSleeping(t *testing.T) {
	seedCacheForEnsureAlive(t)

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": launchResponse{Display: ":99", Width: 800, Height: 600},
		})
	})

	if code := cmdWait([]string{"0"}); code != 0 {
		t.Fatalf("wait 应该成功，got exit code %d", code)
	}
	if got := atomic.LoadInt32(&callCount); got != 1 {
		t.Fatalf("wait 应该先唤醒缓存的目标（调用一次 /internal/launch），实际调用了 %d 次", got)
	}
}

// TestCmdWaitPeriodicallyTouchesTargetDuringLongWait 真实存在的坑（Codex
// review 指出）：wait 最长能睡 maxWaitSeconds=30s，appmirrord 那边
// actor.go 的驱逐保护窗口（interactionLeaseMs）只有 5s——早期实现只在
// wait 开始时唤醒一次，之后整段睡眠期间 appmirrord 完全不知道这个 session
// 还在被使用，5s 保护窗口一过，池子满时一次并发 launch 就能把这个正在被
// wait 有意保留的目标驱逐掉。验证 wait 期间会按 waitTouchInterval 周期性
// 重新调用 ensureAlive()，不是只在开始时唤醒一次就单纯睡到底。
func TestCmdWaitPeriodicallyTouchesTargetDuringLongWait(t *testing.T) {
	seedCacheForEnsureAlive(t)
	origInterval := waitTouchInterval
	waitTouchInterval = 20 * time.Millisecond
	t.Cleanup(func() { waitTouchInterval = origInterval })

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": launchResponse{Display: ":99", Width: 800, Height: 600},
		})
	})

	// 睡 0.1s，20ms 一次 touch，期望至少唤醒一次（开始时那次）+ 中途至少
	// 再触达几次。
	if code := cmdWait([]string{"0.1"}); code != 0 {
		t.Fatalf("wait 应该成功，got exit code %d", code)
	}
	if got := atomic.LoadInt32(&callCount); got < 3 {
		t.Fatalf("wait 期间应该按 waitTouchInterval 周期性重新触达目标，不能只在开始时唤醒一次就单纯睡到底，实际只调用了 %d 次", got)
	}
}

// TestWithInteractionLeasePeriodicallyTouchesTargetDuringSlowInteraction 真实
// 存在的坑（Codex review 指出）：只修 cmdWait 不够——`computer type` 输入的
// 文本长度完全由 agent 决定，没有上限，xdotool 逐字符模拟按键，几百上千
// 字符的文本轻松超过 appmirrord 那边 5s 的驱逐保护窗口；其它动词（click 的
// 双击间隔、scroll 的 --repeat 次数、drag 的多步 mousemove）理论上也没有
// 任何机制保证一定跑得比保护窗口快。验证 withInteractionLease 包住的一段
// 耗时操作期间，会按 waitTouchInterval 周期性重新触达目标，不是只在动作
// 开始前 ensureAlive() 一次就不管了。
func TestWithInteractionLeasePeriodicallyTouchesTargetDuringSlowInteraction(t *testing.T) {
	seedCacheForEnsureAlive(t)
	origInterval := waitTouchInterval
	waitTouchInterval = 20 * time.Millisecond
	t.Cleanup(func() { waitTouchInterval = origInterval })

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": launchResponse{Display: ":99", Width: 800, Height: 600},
		})
	})

	err := withInteractionLease(func() error {
		time.Sleep(100 * time.Millisecond) // 模拟一次耗时的 xdotool 调用（比如输入长文本）
		return nil
	})
	if err != nil {
		t.Fatalf("withInteractionLease 不应该改变 fn 本身的成功结果: %v", err)
	}
	if got := atomic.LoadInt32(&callCount); got < 3 {
		t.Fatalf("fn 执行期间应该按 waitTouchInterval 周期性重新触达目标，实际只调用了 %d 次", got)
	}
}

// TestWithInteractionLeaseStopsTouchingOnceFnReturns 验证 fn 返回之后不会
// 再有额外的 ensureAlive() 调用——续期只在 fn 真正执行期间发生，不能在
// fn 已经跑完之后还继续占用后台 goroutine/发多余的请求。
func TestWithInteractionLeaseStopsTouchingOnceFnReturns(t *testing.T) {
	seedCacheForEnsureAlive(t)
	origInterval := waitTouchInterval
	waitTouchInterval = 20 * time.Millisecond
	t.Cleanup(func() { waitTouchInterval = origInterval })

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": launchResponse{Display: ":99", Width: 800, Height: 600},
		})
	})

	if err := withInteractionLease(func() error { return nil }); err != nil {
		t.Fatalf("fn 本身应该成功: %v", err)
	}
	afterReturn := atomic.LoadInt32(&callCount)
	time.Sleep(100 * time.Millisecond) // 给足几个 ticker 周期的时间
	if got := atomic.LoadInt32(&callCount); got != afterReturn {
		t.Fatalf("fn 返回之后不该再有额外的续期调用，返回时 %d 次，等待之后变成了 %d 次", afterReturn, got)
	}
}

// TestCmdWaitFailsWithoutPriorLaunch wait 跟其它交互动词保持一致：本会话从
// 未 launch 过任何目标时应该报错引导，不能静默跳过唤醒直接睡。
func TestCmdWaitFailsWithoutPriorLaunch(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("BLADE_COMPUTER_CACHE", filepath.Join(dir, "cache.json"))

	if code := cmdWait([]string{"0"}); code == 0 {
		t.Fatal("本会话从未 launch 过任何目标时，wait 应该跟其它交互动词一样报错，不能静默通过")
	}
}

// TestScrollClicksForCapsUnreasonableDeltas 真实存在的坑（Codex review 指出）：
// --dx/--dy 换算成 xdotool click --repeat 的次数之前没有上限，agent 手滑传错
// 一个数量级（比如 --dy 1000000000）会算出几千万次 click，让 xdotool 卡着
// 刷屏刷很久，而不是拿到一个可恢复的校验提示。同 cmdWait 的 maxWaitSeconds
// 一样钳到上限，不直接拒绝。
func TestScrollClicksForCapsUnreasonableDeltas(t *testing.T) {
	cases := []struct {
		name  string
		delta int
		want  int
	}{
		{"零值以下的非零量至少一次", 1, 1},
		{"常规量级按步长换算", scrollStepPixels * 5, 5},
		{"负值按绝对值换算", -scrollStepPixels * 5, 5},
		{"超过上限的正值被钳住", 1_000_000_000, maxScrollClicks},
		{"超过上限的负值被钳住", -1_000_000_000, maxScrollClicks},
		{"恰好等于上限不被误钳", scrollStepPixels * maxScrollClicks, maxScrollClicks},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := scrollClicksFor(c.delta, "dy")
			if got != c.want {
				t.Fatalf("scrollClicksFor(%d) = %d, want %d", c.delta, got, c.want)
			}
			if got > maxScrollClicks {
				t.Fatalf("scrollClicksFor(%d) = %d 超过上限 %d", c.delta, got, maxScrollClicks)
			}
		})
	}
}

// TestEnsureAliveReusesOriginalLaunchCwdNotCurrentCwd 真实存在的坑（Codex
// review 指出）：交互动词（screenshot/click 等）完全可能在跟最初
// computer launch 不同的目录下执行——appmirrord 现在把 cwd 也算进"这是不是
// 同一次 launch"的判据（见 appmirrord/actor.go handleLaunch），ensureAlive
// 做静默唤醒时如果带的是当前这条交互命令自己的 cwd 而不是最初 launch 时的
// cwd，appmirrord 会把这次唤醒误判成一次新的 launch 请求，把正在跑的目标
// 当场收掉重启，用户还没保存的状态就丢了。验证：ensureAlive 发给 appmirrord
// 的 cwd 应该是缓存里最初 launch 时那份，不是测试进程当前的工作目录。
func TestEnsureAliveReusesOriginalLaunchCwdNotCurrentCwd(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("BLADE_COMPUTER_CACHE", filepath.Join(dir, "cache.json"))
	originalLaunchCwd := "/opt/apps/foo/case-a" // 跟测试进程真实的当前工作目录必然不同
	if err := saveCache(cachedTarget{
		Exec: "/opt/apps/foo/bin/foo", Cwd: originalLaunchCwd,
		Display: ":99", Width: 800, Height: 600,
	}); err != nil {
		t.Fatal(err)
	}

	var gotCwd string
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		var req launchRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Fatalf("解析请求体失败: %v", err)
		}
		gotCwd = req.Cwd
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": launchResponse{Display: ":99", Width: 800, Height: 600},
		})
	})

	if _, err := ensureAlive(); err != nil {
		t.Fatalf("ensureAlive 应该成功: %v", err)
	}
	if gotCwd != originalLaunchCwd {
		t.Fatalf("ensureAlive 唤醒时应该带缓存里最初 launch 的 cwd，实际发了 %q，期望 %q",
			gotCwd, originalLaunchCwd)
	}
}
