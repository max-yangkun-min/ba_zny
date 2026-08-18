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
				"error": map[string]string{"message": "已有一个 launch 请求正在处理中，请稍后重试"},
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

// TestEnsureAliveDoesNotRetryGenuineConflict "已有其他目标在运行"是真实的
// 业务冲突（不同 exec/args 撞上正在跑的旧目标），不会随时间自己收敛，重试
// 只是在浪费预算——跟"正在处理中"必须区分对待，命中这种错误应该立刻如实
// 报错，不能被当成可重试的临时状态吞掉。
func TestEnsureAliveDoesNotRetryGenuineConflict(t *testing.T) {
	seedCacheForEnsureAlive(t)

	var callCount int32
	pointAtFakeAppmirrord(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&callCount, 1)
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]string{
				"message": "已有其他目标在运行: /opt/apps/bar/bin/bar []，请先处理旧目标再启动新的",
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
			"error": map[string]string{"message": "已有一个 launch 请求正在处理中，请稍后重试"},
		})
	})

	if _, err := ensureAlive(); err == nil {
		t.Fatal("第一个 launch 一直没跑完时，超过重试预算之后应该报错，不能无限等下去")
	}
}
