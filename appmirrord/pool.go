// pool.go：display 号 / websockify 端口的按会话分配器。只被 actor 一个
// goroutine 调用，不需要锁——acquire/release 都是纯逻辑，没有并发访问。
package main

import (
	"fmt"
	"net"
	"strconv"
)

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
	// occupied[i] 才是"这个槽位是不是空闲"的唯一判据。owner 只在
	// occupied[i] 为 true 时才有意义——computer CLI 在没有 BLADE_SESSION_ID
	// （用户手动终端调试）时会故意用空字符串当 sessionID（见
	// cmd/computer/cache.go），空字符串本身是一个合法的 sessionID 取值，
	// 不能借用它来表示"空闲"：早期实现直接用 owner[i]=="" 判断空闲，
	// acquire("") 占用一个槽位之后这个槽位在外界看来又变回了"空闲"，
	// 后续任何一次 acquire（不管是不是空字符串）都会把同一个槽位分给别的
	// session，两边在同一个 display/RFB 端口上各起一份 Xvnc，要么互相
	// bind 冲突启动失败，要么谁的连的其实是对方的画面（Codex review 指出）。
	occupied []bool
	owner    []string
}

func newSlotPool(max, displayBase, wsPortBase int) *slotPool {
	if max < 1 {
		max = 1
	}
	return &slotPool{
		max: max, displayBase: displayBase, wsPortBase: wsPortBase,
		occupied: make([]bool, max), owner: make([]string, max),
	}
}

func (p *slotPool) acquire(sessionID string) (slot int, ok bool) {
	for i, taken := range p.occupied {
		if !taken {
			p.occupied[i] = true
			p.owner[i] = sessionID
			return i, true
		}
	}
	return -1, false
}

// release 只在这个槽位确实还被 sessionID 占着时才清空——防止一次迟到/重复
// 的 release 调用误放掉一个已经被别的 session 抢到的槽位。
func (p *slotPool) release(slot int, sessionID string) {
	if slot >= 0 && slot < len(p.owner) && p.occupied[slot] && p.owner[slot] == sessionID {
		p.occupied[slot] = false
		p.owner[slot] = ""
	}
}

func (p *slotPool) displayNumFor(slot int) string { return strconv.Itoa(p.displayBase + slot) }
func (p *slotPool) wsPortFor(slot int) string     { return strconv.Itoa(p.wsPortBase + slot) }

// rfbPortFor 是 TigerVNC 按 display 号换算的默认 RFB 端口（5900+display），
// 不是单独配置项——这是 TigerVNC 的既定规则，不是本项目的选型。
func (p *slotPool) rfbPortFor(slot int) int { return 5900 + p.displayBase + slot }

// validatePoolPortRanges 校验 RFB 端口池（5900+displayBase 起 max 个）和
// websockify 端口池（wsPortBase 起 max 个）不重叠、都落在合法 TCP 端口
// 范围内、且都不包含 appmirrord 自己（APPMIRRORD_ADDR，默认 :9224）监听的
// 那个端口。这两个池子各自的起始值分别来自
// APPMIRRORD_DISPLAY_NUM/APPMIRRORD_WEBSOCKIFY_PORT 两个独立的环境变量，
// 默认值 99/6080 搭配默认 max=8 时天然不会撞（RFB 池是 5999-6006，
// websockify 池是 6080-6087），但运营方按容器规格调大
// APPMIRRORD_MAX_CONCURRENT_TARGETS（见 maxConcurrentTargets 头注释"落地前
// 建议实测单路资源占用再定案"，暗示这个值会被调）时，两个池子会各自线性
// 扩张——默认值组合下 max 达到 82 时，RFB 池的最后一个端口
// （5900+99+81=6080）就撞上了 websockify 池的第一个端口，两个槽位各自认为
// 自己独占的端口其实是同一个：要么其中一个进程 bind 失败启动报错，要么
// 更隐蔽地，一路画面的 /stream 转发实际连到了另一路的服务上，把不同
// session 的画面串在一起。这类配置错误应该在启动时直接拒绝、给出清晰
// 原因，不能等运营方调大并发上限之后才在某次随机的槽位分配里偶然暴露成
// 一个难以复现的"画面串了"问题。
//
// 只查两个池子互不重叠还不够——如果 APPMIRRORD_WEBSOCKIFY_PORT 直接配成
// 了 9224（文档写的默认值），或者随便哪个池子线性扩张到覆盖了 9224，
// 那个槽位分到的端口会跟 appmirrord 自己的 HTTP 监听端口（/health、
// /internal/*、/stream 走的都是这一个）撞上——appmirrord 自己已经占着
// 这个端口，那个槽位的 websockify/Xvnc 永远启动不了，分到它的每一次
// launch/stream 都会因为端口冲突失败（Codex review 指出）。appmirrordAddr
// 传的是 main.go 里 APPMIRRORD_ADDR 环境变量的原始值（比如 ":9224"），
// 解析不出端口号（格式非法）时不拿它当校验条件——这种情况 http.ListenAndServe
// 自己会在更早的地方直接失败退出，不需要这里重复报错。
func validatePoolPortRanges(max, displayBase, wsPortBase int, appmirrordAddr string) error {
	rfbLo, rfbHi := 5900+displayBase, 5900+displayBase+max-1
	wsLo, wsHi := wsPortBase, wsPortBase+max-1
	const minPort, maxPort = 1, 65535
	if rfbLo < minPort || rfbHi > maxPort {
		return fmt.Errorf("RFB 端口池 %d-%d 超出合法端口范围(%d-%d)，检查 APPMIRRORD_DISPLAY_NUM 和 APPMIRRORD_MAX_CONCURRENT_TARGETS 的搭配", rfbLo, rfbHi, minPort, maxPort)
	}
	if wsLo < minPort || wsHi > maxPort {
		return fmt.Errorf("websockify 端口池 %d-%d 超出合法端口范围(%d-%d)，检查 APPMIRRORD_WEBSOCKIFY_PORT 和 APPMIRRORD_MAX_CONCURRENT_TARGETS 的搭配", wsLo, wsHi, minPort, maxPort)
	}
	if rfbLo <= wsHi && wsLo <= rfbHi {
		return fmt.Errorf("RFB 端口池 %d-%d 与 websockify 端口池 %d-%d 重叠，调大 APPMIRRORD_DISPLAY_NUM/APPMIRRORD_WEBSOCKIFY_PORT 之间的间距，或调小 APPMIRRORD_MAX_CONCURRENT_TARGETS", rfbLo, rfbHi, wsLo, wsHi)
	}
	if _, portStr, err := net.SplitHostPort(appmirrordAddr); err == nil {
		if ownPort, err := strconv.Atoi(portStr); err == nil {
			if ownPort >= rfbLo && ownPort <= rfbHi {
				return fmt.Errorf("RFB 端口池 %d-%d 覆盖了 appmirrord 自己监听的端口 %d（APPMIRRORD_ADDR），调大 APPMIRRORD_DISPLAY_NUM 或调小 APPMIRRORD_MAX_CONCURRENT_TARGETS", rfbLo, rfbHi, ownPort)
			}
			if ownPort >= wsLo && ownPort <= wsHi {
				return fmt.Errorf("websockify 端口池 %d-%d 覆盖了 appmirrord 自己监听的端口 %d（APPMIRRORD_ADDR），调大 APPMIRRORD_WEBSOCKIFY_PORT 或调小 APPMIRRORD_MAX_CONCURRENT_TARGETS", wsLo, wsHi, ownPort)
			}
		}
	}
	return nil
}
