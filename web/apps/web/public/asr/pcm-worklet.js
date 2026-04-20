// AudioWorklet processor：聚合 Float32 帧为 Int16 PCM，每 ~100ms post 一次
// 主线程发 'flush' 会把剩余 buffer 立刻 post 出来并回一个 'flushed' ack

class PCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.targetSamples = 1600 // 100ms @ 16kHz
    this.buffer = new Float32Array(0)
    this.port.onmessage = (ev) => {
      if (ev.data === "flush") {
        this.flush()
        this.port.postMessage({ type: "flushed" })
      }
    }
  }

  flush() {
    if (this.buffer.length === 0) return
    const pcm = this.floatToInt16(this.buffer)
    this.port.postMessage(pcm.buffer, [pcm.buffer])
    this.buffer = new Float32Array(0)
  }

  floatToInt16(samples) {
    const pcm = new Int16Array(samples.length)
    for (let i = 0; i < samples.length; i += 1) {
      const s = Math.max(-1, Math.min(1, samples[i]))
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff
    }
    return pcm
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const channel = input[0]
    if (!channel || channel.length === 0) return true

    const merged = new Float32Array(this.buffer.length + channel.length)
    merged.set(this.buffer, 0)
    merged.set(channel, this.buffer.length)
    this.buffer = merged

    while (this.buffer.length >= this.targetSamples) {
      const chunk = this.buffer.slice(0, this.targetSamples)
      const pcm = this.floatToInt16(chunk)
      this.port.postMessage(pcm.buffer, [pcm.buffer])
      this.buffer = this.buffer.slice(this.targetSamples)
    }

    return true
  }
}

registerProcessor("pcm-processor", PCMProcessor)
