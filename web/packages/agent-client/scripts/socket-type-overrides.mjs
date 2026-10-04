// Binary Socket.IO payloads cannot be expressed by the JSON schema exporter.
// Edit this input, never the generated socket-events.ts file.
export const socketTypeOverrides = `// Binary payload overrides from scripts/socket-type-overrides.mjs
/**
 * 语音识别音频帧。后端（socketio_handlers.py）两种都收：
 * 裸二进制，或带 request_id 的对象——一条连接上并发多个识别会话时，
 * 只有带 request_id 才能区分是哪一路的音频。
 */
export type AsrAudioPayload =
  | ArrayBuffer
  | Uint8Array
  | { pcm: ArrayBuffer | Uint8Array; request_id?: string }
`
