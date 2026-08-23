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
