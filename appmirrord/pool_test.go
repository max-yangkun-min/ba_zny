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
