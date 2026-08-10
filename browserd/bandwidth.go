package main

import (
	"sync"
	"time"
)

// 全局帧发送带宽预算：整个 browserd 进程（= 一个沙盒容器）共享同一个令牌桶，
// 不管有几路观看连接在推流，加起来都不能冲破这个上限。StreamHandler 里每个
// WebSocket 连接各自独立 dial 一条 CDP 连接、各自截流（互相不知道对方存在），
// 只有在这一层按进程汇总限流才管得住——不然 N 个人同时看同一个标签页放视频，
// 带宽和 CPU 编码开销是真的按 N 倍摊开的。
//
// 用令牌桶而不是固定窗口计数：允许短时突发（翻页、滚动瞬间一串帧）不被卡顿，
// 只压住持续高吞吐（长时间放视频）——日常搜索、看文档基本不受影响，挂视频
// 才会被压到稳态速率附近。
const (
	frameBWSustainedBytesPerSec = 3_000_000 // 稳态上限：3MB/s
	frameBWBurstBytes           = 5_000_000 // 允许瞬时突发到 5MB，再按稳态速率回填
)

type tokenBucket struct {
	mu       sync.Mutex
	tokens   float64
	capacity float64
	rate     float64 // bytes/sec
	last     time.Time
}

func newTokenBucket(ratePerSec, capacity float64) *tokenBucket {
	return &tokenBucket{tokens: capacity, capacity: capacity, rate: ratePerSec, last: time.Now()}
}

// consume 阻塞到攒够 n 字节对应的令牌为止，再按实际字节数扣款，返回 true。等
// 待条件按桶容量封顶——4K 超清单帧本身就可能超过 burst 容量，等真实字节数攒
// 够会永远攒不够、永久卡死，所以只要攒满一整桶就放行；但扣款仍按真实字节数
// 扣（允许扣成负数，即欠费），下一帧要等负债还清才能再发，这样超大帧不会被
// 少算钱，长期平均吞吐仍然精确对应真实发送的字节数，不会超过标称速率。
// 等待过程按 200ms 分片，避免一次性长睡眠；cancel 关闭时立刻放弃并返回
// false、不扣款——调用方所属的连接已经断开时不用还占着共享预算不撒手，
// 拖慢其它还在用这个进程级令牌桶的连接。
func (b *tokenBucket) consume(n int, cancel <-chan struct{}) bool {
	need := float64(n)
	waitFor := need
	if waitFor > b.capacity {
		waitFor = b.capacity
	}
	for {
		select {
		case <-cancel:
			return false
		default:
		}
		b.mu.Lock()
		now := time.Now()
		b.tokens += now.Sub(b.last).Seconds() * b.rate
		if b.tokens > b.capacity {
			b.tokens = b.capacity
		}
		b.last = now
		if b.tokens >= waitFor {
			b.tokens -= need
			b.mu.Unlock()
			return true
		}
		wait := time.Duration((waitFor - b.tokens) / b.rate * float64(time.Second))
		b.mu.Unlock()
		if wait > 200*time.Millisecond {
			wait = 200 * time.Millisecond
		}
		select {
		case <-cancel:
			return false
		case <-time.After(wait):
		}
	}
}

// adjust 不等待、直接按 delta 增减 tokens（可为负）。用于「已经按某个字节数
// 扣过款，但最终真正写出去的字节数不一样」的场景——比如限速等待期间帧被换
// 成了别的大小，调用方按新旧字节数之差在这里补扣/退回，账本才能对上
// writeBin 真正发送的字节数，长期吞吐不会因为换帧而跑偏。
func (b *tokenBucket) adjust(delta int) {
	b.mu.Lock()
	b.tokens -= float64(delta)
	b.mu.Unlock()
}

var frameBandwidth = newTokenBucket(frameBWSustainedBytesPerSec, frameBWBurstBytes)
