package phonesvc

import (
	"encoding/binary"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/mobiled/internal/rtc"
	"github.com/blade-hq/blade-agent/mobiled/internal/websocketbin"
)

// screenFrameHeader 是每个二进制消息的前 8 字节：
//
//	byte 0     flags（bit0 = 关键帧，bit1 = 这条消息是 fMP4 初始化段）
//	byte 1-3   保留
//	byte 4-7   到上一帧的毫秒数（大端）
//
// 前端拿这个头决定播放节奏，不用自己猜帧间隔——编码器的 pts 就是真实间隔，
// 丢掉它会让静止画面和快速动画看起来一样快。
const screenFrameHeaderSize = 8

const (
	screenFlagKeyframe = 1 << 0
	// screenFlagInit 标记这条消息是 fMP4 的 moov。
	//
	// 同时推两种封装是刻意的：WebCodecs 只在 secure context 里可用，
	// `http://某内网域名` 打开时 window.VideoDecoder 不存在，只能走 MSE，
	// 而 MSE 需要容器格式。一条消息同时满足两边，前端按能力挑。
	screenFlagInit = 1 << 1
)

// screenFormat 决定推哪种封装。
type screenFormat int

const (
	// formatRaw 推 Annex-B 裸流（WebCodecs 用）。
	formatRaw screenFormat = iota
	// formatFMP4 推 fMP4 分片（MSE 用）。
	formatFMP4
)

// handleScreen 把编码后的 H.264 直接推给浏览器。
//
// 为什么不只有 WebRTC：媒体流走 UDP，而沙盒跑在 Docker 里时那些 UDP 端口
// 没有发布到宿主，ICE candidate 全是 172.x 的内网地址，浏览器根本到不了。
// WebSocket 走的是已有的 TCP 通道，拓扑上一定能通，代价是多一次转发。
func (s *Service) handleScreen(w http.ResponseWriter, r *http.Request) {
	serial := r.URL.Query().Get("device")
	if serial == "" {
		http.Error(w, "missing device", http.StatusBadRequest)
		return
	}
	device, online := s.hub.Lookup(serial)
	if !online {
		http.Error(w, "device offline", http.StatusConflict)
		return
	}

	conn, err := websocketbin.Upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("phonesvc: screen upgrade: %v", err)
		return
	}

	// 前端用 `?format=mp4` 声明它要 MSE 能吃的封装。默认给裸流：
	// WebCodecs 那条路更省带宽，而 MSE 是 secure context 不可用时的退路。
	format := formatRaw
	if r.URL.Query().Get("format") == "mp4" {
		format = formatFMP4
	}

	relay := s.Relay(serial, device.Addr)
	sink := newScreenSink(conn, format)
	relay.AddScreenSink(sink, nil)

	go func() {
		// 读循环只为了感知断开：这条通道是单向的，客户端不发数据。
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				sink.close()
				relay.RemoveScreenSink(sink, func() {
					// 没人看了就把编码器停掉。MediaProjection 不停会一直录屏，
					// 用户手机上会一直显示"正在共享屏幕"。
					relay.StopSource()
				})
				return
			}
		}
	}()
}

// screenSink 把帧写进一条 WebSocket。
//
// 写入在独立 goroutine 里做：WebSocket 的写是阻塞的，直接写会让慢客户端拖住
// 整个广播循环，手机上表现为画面整体卡顿。队列满了就丢帧——丢一帧 P 帧比
// 让所有观众一起变慢好，下一个关键帧会自己恢复。
type screenSink struct {
	conn   wsWriter
	frames chan screenFrame
	closed chan struct{}
	once   sync.Once

	// mux 只在 MSE 模式下创建。前端用 WebCodecs 时不需要容器。
	mux    *rtc.FMP4Muxer
	format screenFormat
	// 同一时刻只允许一个 init 段，避免两端各写一次 moov。
	initOnce sync.Once
}

type screenFrame struct {
	data        []byte
	keyframe    bool
	dur         time.Duration
	initSegment bool
	// codec 只在初始化段上有值，形如 avc1.640020。
	codec string
}

type wsWriter interface {
	WriteMessage(messageType int, data []byte) error
	Close() error
}

func newScreenSink(conn wsWriter, format screenFormat) *screenSink {
	s := &screenSink{
		conn:   conn,
		frames: make(chan screenFrame, 16),
		closed: make(chan struct{}),
		format: format,
	}
	if format == formatFMP4 {
		s.mux = rtc.NewFMP4Muxer()
	}
	go s.loop()
	return s
}

// SetFormat 按需生成 fMP4 初始化段并推给前端。
func (s *screenSink) SetFormat(codec string, width, height int, parameterSets []byte) {
	if s.format != formatFMP4 || codec != "h264" {
		return
	}
	sps, pps := rtc.SplitParameterSets(parameterSets)
	if len(sps) == 0 || len(pps) == 0 || width <= 0 || height <= 0 {
		return
	}
	init := s.mux.Init(sps, pps, width, height)
	if len(init) == 0 {
		return
	}
	// 把真实的 codec 字符串一起送下去：前端 addSourceBuffer 必须用它，
	// 写错（比如硬编码 Baseline）会被 MSE 拒绝，而错误只有"播放失败"。
	s.enqueue(screenFrame{data: init, initSegment: true, codec: rtc.CodecString(sps)})
}

func (s *screenSink) WriteFrame(data []byte, keyframe bool, dur time.Duration) {
	s.enqueue(screenFrame{data: data, keyframe: keyframe, dur: dur})
}

func (s *screenSink) enqueue(f screenFrame) {
	select {
	case <-s.closed:
		return
	default:
	}
	select {
	case s.frames <- f:
	default:
		// 队列满：丢这一帧。关键帧例外——丢了新的观众要等两秒才有画面；
		// 初始化段更不能丢，丢了 MSE 一帧都放不出来。
		if f.keyframe || f.initSegment {
			select {
			case s.frames <- f:
			case <-s.closed:
			}
		}
	}
}

func (s *screenSink) loop() {
	for {
		select {
		case <-s.closed:
			return
		case f := <-s.frames:
			payload := f.data
			var flags byte
			switch {
			case f.initSegment:
				flags |= screenFlagInit
				// 初始化段的 8 字节头之后先放 codec 字符串（1 字节长度 + 内容），
				// 再接 moov。前端要靠它拼 mime type。
				payload = append(screenCodecPrefix(f.codec), f.data...)
			case s.mux != nil:
				// MSE 模式：每帧都封成 fMP4 分片。
				if out := s.mux.Write(f.data, f.keyframe, f.dur); len(out) > 0 {
					payload = out
				}
				if f.keyframe {
					flags |= screenFlagKeyframe
				}
			case f.keyframe:
				flags |= screenFlagKeyframe
			}
			buf := make([]byte, screenFrameHeaderSize+len(payload))
			buf[0] = flags
			binary.BigEndian.PutUint32(buf[4:8], uint32(f.dur.Milliseconds()))
			copy(buf[screenFrameHeaderSize:], payload)
			if err := s.conn.WriteMessage(2, buf); err != nil {
				s.close()
				return
			}
		}
	}
}

// screenCodecPrefix 把 codec 字符串编成 1 字节长度 + ASCII。
func screenCodecPrefix(codec string) []byte {
	if len(codec) > 255 {
		codec = codec[:255]
	}
	return append([]byte{byte(len(codec))}, []byte(codec)...)
}

func (s *screenSink) Closed() <-chan struct{} { return s.closed }

func (s *screenSink) close() {
	s.once.Do(func() {
		close(s.closed)
		_ = s.conn.Close()
	})
}

var _ rtc.ScreenSink = (*screenSink)(nil)
