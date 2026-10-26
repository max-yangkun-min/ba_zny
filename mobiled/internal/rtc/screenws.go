package rtc

import (
	"log"
	"time"
)

// ScreenSink receives encoded access units for a direct WebSocket viewer.
//
// 与 WebRTC 观众并存：WebRTC 适合能打通 UDP 的拓扑，打不通时（沙盒在
// Docker 里、UDP 端口没法发布到宿主）仍然要有画面。这里的帧和 WebRTC
// 用的是同一份编码结果，只是换个传输通道。
type ScreenSink interface {
	// SetFormat 告知编码格式和参数集。实现可以据此决定怎么包装帧：
	// WebCodecs 能直接吃裸流，MSE 需要先拿到 SPS/PPS 组初始化段。
	SetFormat(codec string, width, height int, parameterSets []byte)
	// WriteFrame 交给实现去序列化。dur 是到上一帧的间隔，前端用它决定
	// 播放节奏。
	WriteFrame(data []byte, keyframe bool, dur time.Duration)
	// Closed 关闭后不再收到帧；实现应在连接断开时关闭它。
	Closed() <-chan struct{}
}

// AddScreenSink 注册一个 WebSocket 观众。
//
// 和 StartSource 一样幂等：第一个观众到来时启动编码器，最后一个离开后由
// 调用方决定是否停——让编码器跟着观众走，没人看的时候不该占着手机的
// MediaProjection。
func (r *Relay) AddScreenSink(sink ScreenSink, onEmpty func()) {
	r.mu.Lock()
	if r.screenSinks == nil {
		r.screenSinks = make(map[ScreenSink]struct{})
	}
	r.screenSinks[sink] = struct{}{}
	r.mu.Unlock()

	if err := r.StartSource(); err != nil {
		log.Printf("screen: start capture failed device=%s: %v", r.opts.Serial, err)
		r.RemoveScreenSink(sink, onEmpty)
		return
	}
	log.Printf("screen: viewer attached device=%s", r.opts.Serial)

	// 新观众没有前面的参考帧，直接接 P 帧解不出来。把最近一个关键帧先补给它，
	// 让它立刻能开始解码，而不是等到下一个关键帧（默认两秒一个）。
	r.mu.Lock()
	keyframe := append([]byte(nil), r.lastKeyframe...)
	params := append([]byte(nil), r.parameterSets...)
	width, height, codec := r.width, r.height, r.codec
	r.mu.Unlock()

	// 参数集可能已经到了（观众晚于采集加入），先补一次。
	if len(params) > 0 {
		sink.SetFormat(codec, width, height, params)
	}
	if len(keyframe) > 0 {
		sink.WriteFrame(keyframe, true, 0)
	}
}

// RemoveScreenSink 注销观众，没有观众时回调 onEmpty。
func (r *Relay) RemoveScreenSink(sink ScreenSink, onEmpty func()) {
	r.mu.Lock()
	delete(r.screenSinks, sink)
	empty := len(r.screenSinks) == 0 && len(r.subs) == 0
	r.mu.Unlock()

	if empty && onEmpty != nil {
		onEmpty()
	}
}

func (r *Relay) broadcastScreen(data []byte, keyframe bool, dur time.Duration) {
	r.mu.Lock()
	sinks := make([]ScreenSink, 0, len(r.screenSinks))
	for s := range r.screenSinks {
		sinks = append(sinks, s)
	}
	r.mu.Unlock()

	for _, s := range sinks {
		select {
		case <-s.Closed():
			r.RemoveScreenSink(s, nil)
			continue
		default:
		}
		s.WriteFrame(data, keyframe, dur)
	}
}

// screenSinkCount 读当前观众数，供状态接口使用。
func (r *Relay) screenSinkCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.screenSinks)
}

// notifyFormat 把参数集告诉所有等着的 sink。
func (r *Relay) notifyFormat(params []byte, width, height int, codec string) {
	if len(params) == 0 {
		return
	}
	r.mu.Lock()
	sinks := make([]ScreenSink, 0, len(r.screenSinks))
	for s := range r.screenSinks {
		sinks = append(sinks, s)
	}
	r.mu.Unlock()
	for _, s := range sinks {
		s.SetFormat(codec, width, height, params)
	}
}
