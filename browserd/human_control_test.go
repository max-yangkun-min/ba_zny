package main

import (
	"testing"
	"time"
)

func TestHumanActivityActiveWithinWindow(t *testing.T) {
	r := &humanActivityRegistry{lastSeen: map[string]time.Time{}}
	r.touch("tab-a")
	if !r.active("tab-a") {
		t.Fatal("刚 touch 过的标签页应判定为活跃")
	}
	if r.active("tab-b") {
		t.Fatal("从未 touch 过的标签页不该判定为活跃")
	}
}

// TestHumanActivityIsPerTab 是这个功能的核心不变量：人在标签 A 上操作，不该
// 影响智能体对同会话下标签 B 的操作——按标签而非按会话记正是为了保证这一点。
func TestHumanActivityIsPerTab(t *testing.T) {
	r := &humanActivityRegistry{lastSeen: map[string]time.Time{}}
	r.touch("tab-a")
	if r.active("tab-b") {
		t.Fatal("标签 A 的活跃度不该波及标签 B——两个标签互不冲突时智能体不该被拦")
	}
}

func TestHumanActivityExpiresAfterWindow(t *testing.T) {
	r := &humanActivityRegistry{lastSeen: map[string]time.Time{}}
	r.mu.Lock()
	r.lastSeen["tab-a"] = time.Now().Add(-humanControlWindow - time.Second)
	r.mu.Unlock()
	if r.active("tab-a") {
		t.Fatal("超过宽限期的标签页不该再判定为活跃，控制权要还给智能体")
	}
}

func TestHumanActivityIgnoresEmptyTarget(t *testing.T) {
	r := &humanActivityRegistry{lastSeen: map[string]time.Time{}}
	r.touch("") // 不该 panic，也不该留下记录
	if r.active("") {
		t.Fatal("空 targetID 不应被判定为活跃")
	}
	if len(r.lastSeen) != 0 {
		t.Fatalf("空 targetID 不该被记录，got %d entries", len(r.lastSeen))
	}
}
