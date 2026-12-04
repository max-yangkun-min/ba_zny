import { Loader2, RefreshCw, Smartphone } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { getAuthedUrl, getClient } from "@/agent/api/client"

/**
 * 会话右侧的手机画面（只读）。
 *
 * **走 WebSocket 推 H.264，不用 WebRTC**：媒体流在 WebRTC 里走 UDP，而沙盒跑在
 * 容器里时那些 UDP 端口没法发布到宿主，ICE candidate 全是浏览器到不了的
 * 172.x 内网地址——协商会成功、画面永远是黑的，还看不出为什么。WebSocket 复用
 * 已有的 TCP 通道，拓扑上一定能通，代价是多一次转发。
 *
 * 解码用 WebCodecs（`VideoDecoder`）直接吃 H.264 access unit。浏览器不支持时
 * 明确说出来，不静默黑屏。
 */

type Phase = "idle" | "connecting" | "live" | "failed"

/** 与 `mobiled/internal/phonesvc/screen.go` 的 screenFrameHeaderSize 对齐。 */
const FRAME_HEADER_SIZE = 8
const FLAG_KEYFRAME = 1
/** 这条消息是 fMP4 初始化段（moov），先喂给 MediaSource 再喂分片。 */
const FLAG_INIT = 2
/** 载荷是错误文本：编码器停了（多半是手机息屏），不是容器有问题。 */
const FLAG_ERROR = 8

export function PhoneMirror({ sessionId }: { sessionId: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const mseRef = useRef<ReturnType<typeof setupMediaSource> | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const decoderRef = useRef<VideoDecoder | null>(null)
  const disposedRef = useRef(false)
  const [phase, setPhase] = useState<Phase>("idle")
  const [reason, setReason] = useState("")
  const [phoneLabel, setPhoneLabel] = useState("")
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // 解码出来的画面尺寸。canvas 不会自己按比例缩放，得把比例交给 CSS。
  const [frameSize, setFrameSize] = useState<{ w: number; h: number } | null>(null)
  // 渲染时要知道用哪个元素；state 而不是 ref，否则切换时不会重新渲染。
  const [useMse, setUseMse] = useState(false)

  const teardown = useCallback(() => {
    const socket = socketRef.current
    socketRef.current = null
    if (socket) {
      try {
        socket.close()
      } catch {
        // 已经断了就算了。
      }
    }
    const decoder = decoderRef.current
    decoderRef.current = null
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close()
      } catch {
        // 同上。
      }
    }
    mseRef.current?.dispose()
    mseRef.current = null
  }, [])

  useEffect(() => {
    disposedRef.current = false
    let cancelled = false

    const start = async () => {
      setPhase("connecting")
      setReason("")
      setBusy(attempt > 0)
      try {
        const phones = await getClient().phones.listForSession(sessionId)
        const target = phones.phones.find((phone) => phone.enabled) ?? phones.phones[0]
        if (!target) throw new Error("本次对话还没有启用手机")
        if (cancelled) return
        setPhoneLabel(target.label)
        if (!target.online) throw new Error("手机没有连上，先在手机上打开连接器")

        // WebCodecs 只在 secure context 里存在。用 http:// 打开内网域名时它
        // 就是不存在的，而此时 MSE 仍然可用——但要 fMP4，所以让后端换封装。
        const useMse = typeof window.VideoDecoder === "undefined"
        if (!cancelled) setUseMse(useMse)
        const url = screenSocketUrl(target.id, sessionId, useMse)
        if (cancelled) return
        const socket = new WebSocket(url)
        socket.binaryType = "arraybuffer"
        socketRef.current = socket

        socket.onopen = () => {
          if (cancelled) return
          setPhase("live")
        }
        socket.onerror = () => {
          if (cancelled) return
          setReason("画面连接失败")
          setPhase("failed")
        }
        socket.onclose = (event) => {
          if (cancelled) return
          // 1000 是我们自己关的（切页签/刷新），不当失败。
          if (event.code === 1000) return
          setReason(event.reason || "画面连接已断开")
          setPhase("failed")
        }
        if (useMse) {
          const media = setupMediaSource(videoRef)
          mseRef.current = media
          socket.onmessage = (event) => {
            if (cancelled) return
            const buf = event.data as ArrayBuffer
            const flags = new Uint8Array(buf, 0, 1)[0]
            if ((flags & FLAG_INIT) !== 0) {
              // 初始化段带一段 codec 前缀（1 字节长度 + ASCII），后端从 SPS
              // 里算出来。硬编码 avc1.42E01E 会被 MSE 拒绝——scrcpy 用的是
              // High profile，档位对不上就只是"播放失败"。
              const bytes = new Uint8Array(buf, FRAME_HEADER_SIZE)
              const codecLen = bytes[0]
              const codec = new TextDecoder().decode(bytes.slice(1, 1 + codecLen))
              media.pushInit(buf.slice(FRAME_HEADER_SIZE + 1 + codecLen), codec)
              return
            }
            media.push(buf.slice(FRAME_HEADER_SIZE))
          }
          media.video.onerror = () => {
            const err = media.video.error
            setReason(`画面播放失败${err ? `（${err.code}: ${err.message || "无描述"}）` : ""}`)
            setPhase("failed")
          }
          media.onAppendError = (message) => {
            setReason(`画面数据异常：${message}`)
            setPhase("failed")
          }
          media.video.onplaying = () => {
            if (!cancelled) setPhase("live")
          }
        } else {
          socket.onmessage = (event) => {
            if (cancelled) return
            const head = new Uint8Array(event.data as ArrayBuffer, 0, 1)[0]
            if ((head & FLAG_ERROR) !== 0) {
              const text = new TextDecoder().decode(
                new Uint8Array(event.data as ArrayBuffer, FRAME_HEADER_SIZE),
              )
              setReason(text)
              setPhase("failed")
              return
            }
            void handleFrame(
              event.data as ArrayBuffer,
              canvasRef,
              decoderRef,
              setFrameSize,
              setReason,
              setPhase,
            )
          }
        }
      } catch (error) {
        if (cancelled) return
        setReason(error instanceof Error ? error.message : "打开画面失败")
        setPhase("failed")
      } finally {
        if (!cancelled) setBusy(false)
      }
    }

    void start()
    return () => {
      cancelled = true
      disposedRef.current = true
      teardown()
    }
  }, [sessionId, attempt, teardown])

  const retry = useCallback(() => {
    teardown()
    setAttempt((value) => value + 1)
  }, [teardown])

  return (
    <div className="flex h-full flex-col bg-black">
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-1.5 text-[11px] text-white/60">
        <Smartphone size={13} aria-hidden />
        <span className="truncate">{phoneLabel || "手机画面"}</span>
        <button
          type="button"
          onClick={retry}
          disabled={busy}
          className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-white/60 hover:bg-white/10 hover:text-white disabled:opacity-50"
          aria-label="刷新画面"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          刷新
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {/* 两条路各用一个元素：WebCodecs 解出 VideoFrame 直接画 canvas；
            MSE 只能吐给 <video>。没用的那个留在 DOM 里但不占位。

            canvas 没有 object-contain：它不会按内容比例缩放，而是被 CSS 的
            max-w/max-h 直接拉伸，手机竖屏画面就会被压扁。改成让宽高比跟着
            位图走、两条边都封顶，居中由外层 flex 负责。 */}
        {useMse ? null : (
          <canvas
            ref={canvasRef}
            className="block max-h-full max-w-full"
            style={{ aspectRatio: frameSize ? `${frameSize.w} / ${frameSize.h}` : undefined }}
          />
        )}
        {/* 只渲染实际在用的那个：空的 <video> 会占住 flex 布局的一格。 */}
        {useMse ? (
          <video
            ref={videoRef}
            className="max-h-full max-w-full object-contain"
            muted
            playsInline
          />
        ) : null}
        {phase !== "live" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-[12px] text-white/60">
            {phase === "connecting" ? (
              <>
                <Loader2 size={18} className="animate-spin" />
                正在连接手机画面…
              </>
            ) : null}
            {phase === "failed" ? (
              <>
                <span>{reason}</span>
                <button
                  type="button"
                  onClick={retry}
                  disabled={busy}
                  className="rounded border border-white/20 px-3 py-1 text-white/80 hover:bg-white/10 disabled:opacity-50"
                >
                  重试
                </button>
              </>
            ) : null}
            {phase === "idle" ? <span>准备中…</span> : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/**
 * 画面 WebSocket 的地址。
 *
 * `getAuthedUrl` 负责把 token 拼进 query：浏览器的 WebSocket 构造器不能带
 * 自定义 header，后端也因此对 WS 走 `allow_query_token`。
 */
function screenSocketUrl(phoneId: string, sessionId: string, useMse: boolean): string {
  const params = new URLSearchParams({ session_id: sessionId })
  if (useMse) params.set("format", "mp4")
  const authed = getAuthedUrl(`/api/phone/${encodeURIComponent(phoneId)}/screen?${params}`)
  return authed.replace(/^http/, "ws")
}

/**
 * 解一帧并画到 canvas。
 *
 * H.264 依赖参数集（SPS/PPS）和解码顺序，所以这里维护一个持续的解码器：
 * 每帧新建一个不仅有开销，还会把参考帧丢掉。
 */
async function handleFrame(
  buffer: ArrayBuffer,
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  decoderRef: React.MutableRefObject<VideoDecoder | null>,
  setFrameSize: (value: { w: number; h: number }) => void,
  setReason: (value: string) => void,
  setPhase: (value: Phase) => void,
): Promise<void> {
  if (buffer.byteLength <= FRAME_HEADER_SIZE) return
  const view = new DataView(buffer)
  const flags = view.getUint8(0)
  const keyframe = (flags & FLAG_KEYFRAME) !== 0
  const data = new Uint8Array(buffer, FRAME_HEADER_SIZE)

  let decoder = decoderRef.current
  if (!decoder || decoder.state === "closed") {
    decoder = createDecoder(canvasRef, setFrameSize)
    decoderRef.current = decoder
  }

  // 第一帧必须是关键帧，否则解码器没有参考帧，只会吐出错误。后端在观众接入时
  // 会先补一个最近的关键帧，所以正常情况下第一帧就满足。
  const chunk = new EncodedVideoChunk({
    type: keyframe ? "key" : "delta",
    timestamp: performance.now() * 1000,
    data,
  })
  try {
    decoder.decode(chunk)
    if (decoderRef.current) setPhase("live")
  } catch (error) {
    setReason(error instanceof Error ? error.message : "画面解码失败")
  }
}

function createDecoder(
  canvasRef: React.RefObject<HTMLCanvasElement | null>,
  setFrameSize: (value: { w: number; h: number }) => void,
): VideoDecoder {
  const decoder = new VideoDecoder({
    output: (frame) => {
      const canvas = canvasRef.current
      const context = canvas?.getContext("2d")
      if (canvas && context) {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth
          canvas.height = frame.displayHeight
          setFrameSize({ w: frame.displayWidth, h: frame.displayHeight })
        }
        context.drawImage(frame, 0, 0)
      }
      frame.close()
    },
    error: () => {
      // 解码器一旦进入 error 就是终态，只能重建。下一次 onFrame 会看到
      // state === "closed" 再建一个新的。
    },
  })
  decoder.configure({ codec: "avc1.42E01E", optimizeForLatency: true })
  return decoder
}

/**
 * MSE 播放器：吃 fMP4 分片。
 *
 * 用 MSE 而不是 WebCodecs 的原因只有一个——`http://` 打开的内网地址不是
 * secure context，`VideoDecoder` 在那里不存在。MSE 没有这个限制。
 *
 * 实现上是"最小可用"：不保留缓冲、不 seek，分片来一个 append 一个。这是
 * 直播流的常态，回看不在需求里。
 */
function setupMediaSource(videoRef: React.RefObject<HTMLVideoElement | null>) {
  const mediaSource = new MediaSource()
  let sourceBuffer: SourceBuffer | null = null
  let pendingInit: ArrayBuffer | undefined
  let pending: ArrayBuffer[] = []
  let configured = false
  let pendingCodec = ""
  // WebSocket 的消息回调可能比清理晚一步：effect 已经 dispose，队列里还压着
  // 帧。此时再 appendBuffer 会抛 "SourceBuffer has been removed from the
  // parent media source"，而那个错误看起来像容器有问题，会把人带偏。
  let disposed = false

  const video = videoRef.current ?? document.createElement("video")
  video.src = URL.createObjectURL(mediaSource)

  const flush = () => {
    if (disposed || !sourceBuffer || mediaSource.readyState !== "open") return
    if (sourceBuffer.updating) return
    const next = pendingInit ?? pending.shift()
    if (!next) return
    pendingInit = undefined
    try {
      sourceBuffer.appendBuffer(next)
    } catch (error) {
      pending = []
      // 容器不合法和"buffer 被移除"是两回事，区分开才看得出该修哪边。
      const name = error instanceof DOMException ? error.name : ""
      if (name === "InvalidStateError") {
        disposed = true
        sourceBuffer = null
        return
      }
      throw error
    }
  }

  const attach = () => {
    if (disposed || configured || !pendingCodec) return
    configured = true
    sourceBuffer = mediaSource.addSourceBuffer(`video/mp4; codecs="${pendingCodec}"`)
    sourceBuffer.mode = "segments"
    sourceBuffer.addEventListener("updateend", flush)
    sourceBuffer.addEventListener("error", () => {
      // MediaSource 的 SourceBuffer 一旦出错就废了，只能重建播放器。
      mediaSource.endOfStream("decode")
    })
    // 播放位置永远追最新：缓冲区堆起来只会让延迟越来越高。
    sourceBuffer.addEventListener("updateend", () => {
      if (video.buffered.length > 0) {
        const end = video.buffered.end(video.buffered.length - 1)
        if (end - video.currentTime > 1) video.currentTime = end - 0.3
      }
    })
    void video.play().catch(() => {
      // 自动播放被拦是正常的，用户点一下就好；不当作失败。
    })
    flush()
  }

  mediaSource.addEventListener("sourceopen", attach)

  return {
    video,
    onAppendError: (_message: string) => {},
    pushInit(data: ArrayBuffer, codec: string) {
      if (disposed) return
      // 初始化段先写入缓冲区，等待 sourceopen 时也不参与普通分片的裁切。
      pendingInit = data
      pendingCodec = codec
      // sourceopen 可能已经发生过了（它只触发一次），此时要立刻建 SourceBuffer。
      if (mediaSource.readyState === "open" && !configured) attach()
      else flush()
    },
    push(data: ArrayBuffer) {
      if (disposed) return
      pending.push(data)
      // 积压太多说明消费跟不上（标签页切到后台之类），丢掉旧帧追最新——
      // 直播流不需要完整性，越攒延迟越高。
      if (pending.length > 120) pending = pending.slice(-40)
      flush()
    },
    dispose() {
      disposed = true
      pendingInit = undefined
      pending = []
      if (sourceBuffer) {
        try {
          mediaSource.removeSourceBuffer(sourceBuffer)
        } catch {
          // 已经没了。
        }
        sourceBuffer = null
      }
      try {
        URL.revokeObjectURL(video.src)
      } catch {
        // 同上。
      }
    },
  }
}
