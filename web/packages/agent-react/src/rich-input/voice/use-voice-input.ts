import { useCallback, useEffect, useRef, useState } from "react"
import { useBladeClient } from "../../context"
import type { UseVoiceInputOptions, UseVoiceInputResult, VoiceInputStatus } from "./use-tiptap-voice-input"
import { buildVoiceInputUnavailableError, type VoiceInputError } from "./voice-input-support"

interface Session {
  requestId: string
  stream: MediaStream
  ctx: AudioContext
  source: MediaStreamAudioSourceNode
  workletNode: AudioWorkletNode
  handlers: {
    partial: (data: unknown) => void
    final: (data: unknown) => void
    error: (data: unknown) => void
  }
  disposed: boolean
  flushAck: (() => void) | null
}

const STARTUP_TIMEOUT_MS = 6000
const STOP_TIMEOUT_MS = 30000
const FLUSH_ACK_TIMEOUT_MS = 200

function matchesRequest(data: unknown, requestId: string): boolean {
  const rid = (data as { request_id?: string })?.request_id
  return !rid || rid === requestId
}

export function useVoiceInput(options: UseVoiceInputOptions): UseVoiceInputResult {
  const client = useBladeClient()
  const clientRef = useRef(client)
  clientRef.current = client
  const getSocket = useCallback(() => clientRef.current.socket(), [])
  const [status, setStatus] = useState<VoiceInputStatus>("idle")
  const [error, setError] = useState<string | null>(null)
  const [level, setLevel] = useState(0)
  const sessionRef = useRef<Session | null>(null)
  const stoppingRef = useRef(false)
  const startAbortRef = useRef<AbortController | null>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const reportError = useCallback((err: string | VoiceInputError) => {
    const payload = typeof err === "string" ? { title: err } : err
    setError(payload.title)
    setStatus("error")
    setLevel(0)
    optionsRef.current.onError?.(payload)
  }, [])

  const disposeSession = useCallback((s: Session) => {
    if (s.disposed) return
    s.disposed = true
    const socket = getSocket()
    socket.off("asr:partial", s.handlers.partial)
    socket.off("asr:final", s.handlers.final)
    socket.off("asr:error", s.handlers.error)
    try {
      s.workletNode.port.onmessage = null
      s.workletNode.disconnect()
    } catch {}
    try {
      s.source.disconnect()
    } catch {}
    try {
      for (const t of s.stream.getTracks()) t.stop()
    } catch {}
    try {
      void s.ctx.close()
    } catch {}
  }, [getSocket])

  const stop = useCallback(async () => {
    startAbortRef.current?.abort()
    const s = sessionRef.current
    if (!s || stoppingRef.current) {
      setStatus((prev) => (prev === "error" ? "error" : "idle"))
      return
    }
    stoppingRef.current = true
    setStatus("stopping")

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FLUSH_ACK_TIMEOUT_MS)
      s.flushAck = () => {
        clearTimeout(timer)
        resolve()
      }
      try {
        s.workletNode.port.postMessage("flush")
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })

    const socket = getSocket()
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off("asr:closed", onClosed)
        resolve()
      }
      const onClosed = (data: unknown) => {
        if (matchesRequest(data, s.requestId)) finish()
      }
      const timer = setTimeout(finish, STOP_TIMEOUT_MS)
      socket.on("asr:closed", onClosed)
      socket.emit("asr:stop", { request_id: s.requestId })
    })

    disposeSession(s)
    if (sessionRef.current === s) {
      sessionRef.current = null
    }
    stoppingRef.current = false
    setLevel(0)
    setStatus((prev) => (prev === "error" ? "error" : "idle"))
  }, [disposeSession, getSocket])

  const start = useCallback(async () => {
    if (
      sessionRef.current ||
      (startAbortRef.current && !startAbortRef.current.signal.aborted) ||
      stoppingRef.current
    ) {
      return
    }
    const abort = new AbortController()
    startAbortRef.current = abort
    setError(null)
    setStatus("starting")

    if (typeof window === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      if (startAbortRef.current === abort) startAbortRef.current = null
      reportError(buildVoiceInputUnavailableError())
      return
    }

    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let workletNode: AudioWorkletNode | null = null
    const socket = getSocket()
    const requestId =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `asr-${Date.now()}-${Math.random().toString(36).slice(2)}`
    let backendStarted = false
    let backendStopped = false
    const stopBackend = () => {
      if (!backendStarted || backendStopped) return
      backendStopped = true
      try {
        socket.emit("asr:stop", { request_id: requestId })
      } catch {}
    }

    const cleanupPartial = () => {
      if (workletNode) {
        try {
          workletNode.port.onmessage = null
          workletNode.disconnect()
        } catch {}
      }
      if (source) {
        try {
          source.disconnect()
        } catch {}
      }
      if (stream) {
        try {
          for (const t of stream.getTracks()) t.stop()
        } catch {}
      }
      if (ctx) {
        try {
          void ctx.close()
        } catch {}
      }
    }

    const checkCancelled = (): boolean => {
      if (abort.signal.aborted) {
        cleanupPartial()
        stopBackend()
        return true
      }
      return false
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      if (checkCancelled()) return
      const AudioCtx: typeof AudioContext =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext!
      ctx = new AudioCtx({ sampleRate: 16000 })
      await ctx.audioWorklet.addModule(optionsRef.current.workletUrl)
      if (checkCancelled()) return
      source = ctx.createMediaStreamSource(stream)
      workletNode = new AudioWorkletNode(ctx, "pcm-processor")

      await new Promise<void>((resolve, reject) => {
        let settled = false
        const finish = (ok: boolean, err?: string) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          socket.off("asr:ready", onReady)
          socket.off("asr:error", onEarlyError)
          abort.signal.removeEventListener("abort", onAbort)
          if (ok) resolve()
          else reject(new Error(err ?? "unknown"))
        }
        const onReady = (data: unknown) => {
          if (matchesRequest(data, requestId)) finish(true)
        }
        const onEarlyError = (data: unknown) => {
          if (!matchesRequest(data, requestId)) return
          finish(false, (data as { message?: string })?.message ?? "后端语音识别启动失败")
        }
        const onAbort = () => finish(false, "语音识别启动已取消")
        const timer = setTimeout(() => finish(false, "语音识别连接超时"), STARTUP_TIMEOUT_MS)
        socket.on("asr:ready", onReady)
        socket.on("asr:error", onEarlyError)
        abort.signal.addEventListener("abort", onAbort, { once: true })
        if (abort.signal.aborted) {
          onAbort()
          return
        }
        backendStarted = true
        socket.emit("asr:start", { request_id: requestId })
      })
      if (checkCancelled()) return

      const onPartial = (data: unknown) => {
        if (!matchesRequest(data, requestId)) return
        const text = (data as { text?: string })?.text
        if (text) optionsRef.current.onPartial?.(text)
      }
      const onFinal = (data: unknown) => {
        if (!matchesRequest(data, requestId)) return
        const text = (data as { text?: string })?.text
        if (text) optionsRef.current.onFinal?.(text)
      }
      const onError = (data: unknown) => {
        if (!matchesRequest(data, requestId)) return
        const msg = (data as { message?: string })?.message ?? "语音识别失败"
        const cur = sessionRef.current
        if (cur && cur.requestId === requestId) {
          sessionRef.current = null
          disposeSession(cur)
        }
        reportError(msg)
      }
      socket.on("asr:partial", onPartial)
      socket.on("asr:final", onFinal)
      socket.on("asr:error", onError)

      const session: Session = {
        requestId,
        stream,
        ctx,
        source,
        workletNode,
        handlers: { partial: onPartial, final: onFinal, error: onError },
        disposed: false,
        flushAck: null,
      }

      workletNode.port.onmessage = (ev) => {
        const msg = ev.data as
          | { type: "flushed" }
          | { type: "audio"; pcm: ArrayBuffer; level: number }
          | undefined
        if (!msg || typeof msg !== "object") return
        if (msg.type === "flushed") {
          session.flushAck?.()
          session.flushAck = null
          return
        }
        if (msg.type !== "audio") return
        if (!(msg.pcm instanceof ArrayBuffer) || msg.pcm.byteLength === 0) return
        setLevel(Math.min(1, msg.level * 4))
        socket.emit("asr:audio", { pcm: msg.pcm, request_id: requestId })
      }
      source.connect(workletNode)

      sessionRef.current = session
      setStatus("recording")
    } catch (err) {
      cleanupPartial()
      if (abort.signal.aborted) {
        stopBackend()
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      reportError(msg)
    } finally {
      if (startAbortRef.current === abort) startAbortRef.current = null
    }
  }, [reportError, disposeSession, getSocket])

  useEffect(() => {
    return () => {
      startAbortRef.current?.abort()
      const s = sessionRef.current
      if (s) {
        sessionRef.current = null
        disposeSession(s)
        try {
          getSocket().emit("asr:stop", { request_id: s.requestId })
        } catch {}
      }
    }
  }, [disposeSession, getSocket])

  return { status, error, level, start, stop }
}
