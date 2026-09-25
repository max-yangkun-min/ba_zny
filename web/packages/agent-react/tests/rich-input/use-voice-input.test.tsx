// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import type { BladeClient } from "@blade-hq/agent-client"
import type { ReactNode } from "react"
import { BladeProvider } from "../../src/context"
import {
  type UseTiptapVoiceInputResult,
  type UseVoiceInputResult,
  useTiptapVoiceInput,
} from "../../src/rich-input/voice/use-tiptap-voice-input"
import { useVoiceInput } from "../../src/rich-input/voice/use-voice-input"

const socket = { on: vi.fn(), off: vi.fn(), emit: vi.fn() }
const client = { socket: () => socket } as unknown as BladeClient

function withClient(node: ReactNode) {
  return <BladeProvider client={client}>{node}</BladeProvider>
}

let voice: UseVoiceInputResult
let tiptapVoice: UseTiptapVoiceInputResult
let root: Root
let container: HTMLDivElement

function Probe() {
  voice = useVoiceInput({ workletUrl: "/worklet.js" })
  return null
}

function TiptapProbe() {
  tiptapVoice = useTiptapVoiceInput({ editorRef: { current: null }, workletUrl: "/worklet.js", useVoiceInput })
  return null
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  container = document.createElement("div")
  root = createRoot(container)
  act(() => root.render(withClient(<Probe />)))
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it("unmount stops a stream returned after getUserMedia was cancelled", async () => {
  let releaseStream!: (stream: MediaStream) => void
  const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => { releaseStream = resolve }))
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } })
  const stopTrack = vi.fn()
  const stream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream

  let started!: Promise<void>
  await act(async () => { started = voice.start() })
  act(() => root.unmount())
  releaseStream(stream)
  await act(async () => started)

  expect(stopTrack).toHaveBeenCalledOnce()
  expect(socket.emit).not.toHaveBeenCalledWith("asr:start", expect.anything())
})

it("can restart while a cancelled permission request is still pending", async () => {
  const releaseStreams: Array<(stream: MediaStream) => void> = []
  const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => {
    releaseStreams.push(resolve)
  }))
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } })

  await act(async () => { void voice.start() })
  await act(async () => { await voice.stop() })
  await act(async () => { void voice.start() })

  expect(getUserMedia).toHaveBeenCalledTimes(2)
  expect(voice.status).toBe("starting")

  const stopTrack = vi.fn()
  releaseStreams[0]({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream)
  await act(async () => { await Promise.resolve() })
  expect(stopTrack).toHaveBeenCalledOnce()
  expect(voice.status).toBe("starting")
})

it("stop cancels the pending ready handshake and releases audio resources", async () => {
  const stopTrack = vi.fn()
  const close = vi.fn()
  const disconnectSource = vi.fn()
  const disconnectWorklet = vi.fn()
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) },
  })
  vi.stubGlobal("AudioContext", class {
    audioWorklet = { addModule: vi.fn(async () => {}) }
    createMediaStreamSource() { return { connect: vi.fn(), disconnect: disconnectSource } }
    close = close
  })
  vi.stubGlobal("AudioWorkletNode", class {
    port = { onmessage: null, postMessage: vi.fn() }
    disconnect = disconnectWorklet
  })

  let started!: Promise<void>
  await act(async () => { started = voice.start(); await Promise.resolve() })
  expect(socket.emit).toHaveBeenCalledWith("asr:start", expect.anything())

  await act(async () => { await voice.stop(); await started })

  expect(socket.emit).toHaveBeenCalledWith("asr:stop", expect.anything())
  expect(stopTrack).toHaveBeenCalledOnce()
  expect(disconnectSource).toHaveBeenCalledOnce()
  expect(disconnectWorklet).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(voice.status).toBe("idle")
  expect(voice.error).toBeNull()
})

it("a second editor microphone click cancels startup", async () => {
  act(() => root.render(withClient(<TiptapProbe />)))
  let releaseStream!: (stream: MediaStream) => void
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: () => new Promise<MediaStream>((resolve) => { releaseStream = resolve }),
    },
  })
  const stopTrack = vi.fn()

  await act(async () => { tiptapVoice.toggle(); await Promise.resolve() })
  expect(tiptapVoice.status).toBe("starting")
  await act(async () => { tiptapVoice.toggle(); await Promise.resolve() })
  releaseStream({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream)
  await act(async () => { await Promise.resolve() })

  expect(stopTrack).toHaveBeenCalledOnce()
  expect(tiptapVoice.status).toBe("idle")
})
