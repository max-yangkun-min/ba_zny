// pool.go：display 号 / websockify 端口的按会话分配器。只被 actor 一个
// goroutine 调用，不需要锁——acquire/release 都是纯逻辑，没有并发访问。
package main

import "strconv"

const defaultMaxConcurrentTargets = 8

// maxConcurrentTargets 读取并发目标上限。每一路目标都对应一份真实的
// Xvnc+websockify+目标应用进程资源占用，默认给一个保守值，运营方按容器规格
// 通过环境变量调大——这个默认值目前没有实测数据支撑，落地前建议在真实环境
// 用真实应用测一下单路资源占用再定案。池子满了不是硬拒绝：actor 会先在
// 没有活跃 /stream 连接的会话里挑一个最久没动静的自动腾位置（见
// daemonActor.findEvictionCandidate），只有连这样的候选都找不到（所有槽位
// 都正被人看着）才会真的拒绝，所以这个默认值不必设得特别激进。
func maxConcurrentTargets() int {
	n, err := strconv.Atoi(envOr("APPMIRRORD_MAX_CONCURRENT_TARGETS", "8"))
	if err != nil || n < 1 {
		return defaultMaxConcurrentTargets
	}
	return n
}

// slotPool 按槽位分配 display 号 / websockify 端口：槽位 i 对应
// display=displayBase+i、websockify 端口=wsPortBase+i。max=1 时行为退化成
// 现状的单实例模型（唯一槽位固定复用同一组 display/端口），是刻意保留的
// 退化路径。
type slotPool struct {
	max         int
	displayBase int
	wsPortBase  int
	owner       []string // "" = 空闲，否则是持有它的 sessionID
}

func newSlotPool(max, displayBase, wsPortBase int) *slotPool {
	if max < 1 {
		max = 1
	}
	return &slotPool{max: max, displayBase: displayBase, wsPortBase: wsPortBase, owner: make([]string, max)}
}

func (p *slotPool) acquire(sessionID string) (slot int, ok bool) {
	for i, o := range p.owner {
		if o == "" {
			p.owner[i] = sessionID
			return i, true
		}
	}
	return -1, false
}

// release 只在 owner 确实还是 sessionID 时才清空槽位——防止一次迟到/重复的
// release 调用误放掉一个已经被别的 session 抢到的槽位。
func (p *slotPool) release(slot int, sessionID string) {
	if slot >= 0 && slot < len(p.owner) && p.owner[slot] == sessionID {
		p.owner[slot] = ""
	}
}

func (p *slotPool) displayNumFor(slot int) string { return strconv.Itoa(p.displayBase + slot) }
func (p *slotPool) wsPortFor(slot int) string     { return strconv.Itoa(p.wsPortBase + slot) }

// rfbPortFor 是 TigerVNC 按 display 号换算的默认 RFB 端口（5900+display），
// 不是单独配置项——这是 TigerVNC 的既定规则，不是本项目的选型。
func (p *slotPool) rfbPortFor(slot int) int { return 5900 + p.displayBase + slot }
