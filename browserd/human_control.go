// human_control.go：按"标签页"（CDP target）检测"人是不是正在手动操作它"，
// 供智能体侧（chrome-cli）在动手前自动避让，避免和人手上的操作互相打架。
//
// 按标签页而不是按会话记：人和智能体经常同一会话下各自操作不同标签页（人手动
// 核对某个页面时，智能体继续测别的页面），按会话粒度会误伤这种无冲突的并行
// 场景——只有真的操作同一个标签页才该互相避让。
//
// 设计：不引入一个需要显式开关/超时兜底的"接管模式"状态机——直接派生自真实的
// 鼠标/键盘输入活跃度。人在操作，最近几秒内必然有输入事件持续到达；人停手后，
// 这个状态几秒内自动过期，控制权自动还给智能体，不存在"忘记切回自动模式导致
// 智能体永久卡死"这类问题，纯内存态，不用持久化。
package main

import (
	"sync"
	"time"
)

// humanControlWindow：最近一次人工输入到判定为"人已放手"之间的宽限期。
// 太短：人两次点击之间的正常停顿会被误判为"放手"，智能体插进来抢操作；
// 太长：人已经离开面板，智能体却要空等这么久才能恢复工作。
const humanControlWindow = 6 * time.Second

type humanActivityRegistry struct {
	mu       sync.Mutex
	lastSeen map[string]time.Time // targetID(标签页) -> 最近一次人工输入时刻
}

var humanActivity = &humanActivityRegistry{lastSeen: map[string]time.Time{}}

// touch 记录该标签页刚发生一次人工输入（鼠标/滚轮/键盘/粘贴）。
func (r *humanActivityRegistry) touch(targetID string) {
	if targetID == "" {
		return
	}
	r.mu.Lock()
	r.lastSeen[targetID] = time.Now()
	r.mu.Unlock()
}

// active 报告该标签页最近 humanControlWindow 内是否有人工输入——即"是否该让
// 智能体暂停对它的操作"。targetID 为空一律不拦截。
func (r *humanActivityRegistry) active(targetID string) bool {
	if targetID == "" {
		return false
	}
	r.mu.Lock()
	last, ok := r.lastSeen[targetID]
	r.mu.Unlock()
	return ok && time.Since(last) < humanControlWindow
}
