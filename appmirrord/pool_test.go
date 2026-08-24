package main

import "testing"

func TestSlotPoolAcquireReleaseExhaustion(t *testing.T) {
	p := newSlotPool(2, 99, 6080)

	slotA, ok := p.acquire("a")
	if !ok || slotA < 0 {
		t.Fatalf("第一个 session 应该拿到槽位: slot=%d ok=%v", slotA, ok)
	}
	slotB, ok := p.acquire("b")
	if !ok || slotB == slotA {
		t.Fatalf("第二个 session 应该拿到不同的槽位: slotA=%d slotB=%d ok=%v", slotA, slotB, ok)
	}

	if _, ok := p.acquire("c"); ok {
		t.Fatal("池子已满（max=2），第三个 session 应该拿不到槽位")
	}

	p.release(slotA, "a")
	slotC, ok := p.acquire("c")
	if !ok {
		t.Fatal("释放一个槽位之后，新 session 应该能拿到它")
	}
	if slotC != slotA {
		t.Fatalf("应该复用刚释放的槽位 %d，实际拿到 %d", slotA, slotC)
	}
}

// TestSlotPoolReleaseIgnoresWrongOwner 一次迟到/重复的 release 调用不应该
// 误放掉一个已经被别的 session 抢到的槽位——这是防御 actor.go 里
// teardownDoneMsg 可能因为极端时序重复到达（当前设计不会，但 release 本身
// 应该对这种误用免疫）。
func TestSlotPoolReleaseIgnoresWrongOwner(t *testing.T) {
	p := newSlotPool(1, 99, 6080)
	slot, ok := p.acquire("a")
	if !ok {
		t.Fatal("应该拿到槽位")
	}
	p.release(slot, "wrong-owner")
	if _, ok := p.acquire("b"); ok {
		t.Fatal("owner 不匹配的 release 不应该生效，槽位应该仍然被 a 占用")
	}
}

func TestSlotPoolPortAndDisplayDerivation(t *testing.T) {
	p := newSlotPool(3, 99, 6080)
	if got := p.displayNumFor(0); got != "99" {
		t.Fatalf("displayNumFor(0) = %q, want 99", got)
	}
	if got := p.displayNumFor(2); got != "101" {
		t.Fatalf("displayNumFor(2) = %q, want 101", got)
	}
	if got := p.wsPortFor(0); got != "6080" {
		t.Fatalf("wsPortFor(0) = %q, want 6080", got)
	}
	if got := p.wsPortFor(2); got != "6082" {
		t.Fatalf("wsPortFor(2) = %q, want 6082", got)
	}
	if got := p.rfbPortFor(0); got != 5999 {
		t.Fatalf("rfbPortFor(0) = %d, want 5999 (5900+99)", got)
	}
	if got := p.rfbPortFor(2); got != 6001 {
		t.Fatalf("rfbPortFor(2) = %d, want 6001 (5900+101)", got)
	}
}

func TestNewSlotPoolClampsMaxToAtLeastOne(t *testing.T) {
	p := newSlotPool(0, 99, 6080)
	if p.max != 1 {
		t.Fatalf("max<1 应该被钳到 1，实际 %d", p.max)
	}
	if len(p.owner) != 1 {
		t.Fatalf("owner 切片长度应该跟 max 一致，实际 %d", len(p.owner))
	}
}

// TestSlotPoolAcquireWithEmptySessionIDDoesNotLookFree 真实存在的坑（Codex
// review 指出）：没有 BLADE_SESSION_ID（用户手动终端调试）时 computer CLI
// 故意用空字符串当 sessionID（见 cmd/computer/cache.go）。早期实现直接用
// owner[i]=="" 判断槽位是不是空闲，acquire("") 占用一个槽位之后，owner[i]
// 又变回了 ""——在外界看来跟"从没被占用过"没有区别，紧接着任何一次 acquire
// 都会把同一个槽位误判成空闲、分给别的 session，两边在同一个 display/RFB
// 端口上各起一份 Xvnc。验证：空字符串 sessionID 占用槽位之后，池子已满时
// 后续 acquire 应该正确失败，不能把这个被占用的槽位当空闲分出去。
func TestSlotPoolAcquireWithEmptySessionIDDoesNotLookFree(t *testing.T) {
	p := newSlotPool(1, 99, 6080)

	slot, ok := p.acquire("")
	if !ok {
		t.Fatal("空字符串 sessionID 应该能正常拿到槽位（手动调试场景的合法取值）")
	}

	if _, ok := p.acquire("real-session"); ok {
		t.Fatal("槽位已经被空字符串 sessionID 占用，池子只有 1 个槽位，" +
			"后续 acquire 不应该再成功——不能把这个被占用的槽位误判成空闲")
	}

	// release 用正确的 owner（同样是空字符串）应该能正常放掉。
	p.release(slot, "")
	if _, ok := p.acquire("real-session"); !ok {
		t.Fatal("正确 release 之后，槽位应该重新可用")
	}
}

// TestValidatePoolPortRangesAcceptsProductionDefaults 默认值组合（displayBase=99,
// wsPortBase=6080）搭配默认 max=8 时天然不会撞：RFB 池是 5999-6006，
// websockify 池是 6080-6087，两边隔着一大段空隙，不应该被拒绝。
func TestValidatePoolPortRangesAcceptsProductionDefaults(t *testing.T) {
	if err := validatePoolPortRanges(8, 99, 6080, ":9224"); err != nil {
		t.Fatalf("默认配置组合不应该被拒绝: %v", err)
	}
}

// TestValidatePoolPortRangesRejectsOverlapAtScale 真实存在的坑（Codex
// review 指出）：默认 displayBase=99/wsPortBase=6080 组合下，
// APPMIRRORD_MAX_CONCURRENT_TARGETS 调到 82 时，RFB 池最后一个端口
// （5900+99+81=6080）撞上 websockify 池的第一个端口——两个槽位各自认为
// 自己独占的端口其实是同一个，要么其中一个进程 bind 失败，要么更隐蔽地，
// 一路画面的 /stream 转发实际连到了另一路的服务上。验证 max=82 应该被
// 拒绝，81（刚好不重叠）应该被接受，把边界卡准。
func TestValidatePoolPortRangesRejectsOverlapAtScale(t *testing.T) {
	if err := validatePoolPortRanges(82, 99, 6080, ":9224"); err == nil {
		t.Fatal("max=82 时 RFB 池会撞上 websockify 池的第一个端口，应该被拒绝")
	}
	if err := validatePoolPortRanges(81, 99, 6080, ":9224"); err != nil {
		t.Fatalf("max=81 时两个池子刚好不重叠（RFB 最后一个端口 6079，websockify 第一个端口 6080），不应该被拒绝: %v", err)
	}
}

// TestValidatePoolPortRangesRejectsOutOfRangePort 校验端口范围本身也要卡住
// ——displayBase 配得太大时，RFB 端口（5900+displayBase+slot）可能直接超出
// 65535 这个 TCP 端口上限。
func TestValidatePoolPortRangesRejectsOutOfRangePort(t *testing.T) {
	if err := validatePoolPortRanges(8, 60000, 6080, ":9224"); err == nil {
		t.Fatal("displayBase 配得太大导致 RFB 端口超出合法范围时应该被拒绝")
	}
}

// TestValidatePoolPortRangesRejectsOverlapWithOwnListenPort 真实存在的坑
// （Codex review 指出）：只查 RFB 池和 websockify 池互不重叠还不够——如果
// APPMIRRORD_WEBSOCKIFY_PORT 直接配成了文档写的默认值 9224（跟
// APPMIRRORD_ADDR 默认监听端口撞了），或者随便哪个池子线性扩张到覆盖了
// 9224，appmirrord 自己已经占着这个端口（/health、/internal/*、/stream
// 都走它），那个槽位的 websockify/Xvnc 永远启动不了，分到它的每一次
// launch/stream 都会因为端口冲突失败。验证两种覆盖方式都会被拒绝：
// websockify 池直接从 9224 开始、以及 RFB 池线性扩张到覆盖 9224。
func TestValidatePoolPortRangesRejectsOverlapWithOwnListenPort(t *testing.T) {
	if err := validatePoolPortRanges(8, 99, 9224, ":9224"); err == nil {
		t.Fatal("websockify 端口池从 9224 开始，直接撞上 appmirrord 自己的监听端口，应该被拒绝")
	}
	// displayBase 配得够大，让 RFB 池（5900+displayBase 起）线性扩张到
	// 覆盖 9224，即使跟 websockify 池本身互不重叠也该被拒绝。
	if err := validatePoolPortRanges(8, 3320, 6080, ":9224"); err == nil {
		t.Fatal("RFB 端口池扩张到覆盖了 appmirrord 自己的监听端口，应该被拒绝")
	}
	// 解析不出端口号（比如空字符串、格式非法）时不拿它当校验条件——这种
	// 情况 http.ListenAndServe 自己会更早失败退出，这里不需要重复报错，
	// 也不应该无差别拒绝所有配置。
	if err := validatePoolPortRanges(8, 99, 6080, "not-a-valid-addr"); err != nil {
		t.Fatalf("APPMIRRORD_ADDR 格式非法时不应该让端口池校验本身失败: %v", err)
	}
}
