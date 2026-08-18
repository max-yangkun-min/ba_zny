/** @novnc/novnc 未提供 TypeScript 声明时的占位类型，只声明本仓库实际用到的部分
 * （见 docs/API.md），不是完整 API 面。 */
declare module "@novnc/novnc" {
  export interface RFBEventMap {
    connect: CustomEvent<Record<string, never>>
    disconnect: CustomEvent<{ clean: boolean }>
    securityfailure: CustomEvent<{ status: number; reason?: string }>
    credentialsrequired: CustomEvent<{ types: string[] }>
  }

  export default class RFB extends EventTarget {
    constructor(
      target: HTMLElement,
      urlOrChannel: string | WebSocket,
      options?: {
        shared?: boolean
        credentials?: { username?: string; password?: string; target?: string }
        wsProtocols?: string[]
      },
    )
    viewOnly: boolean
    scaleViewport: boolean
    clipViewport: boolean
    resizeSession: boolean
    background: string
    /** 0-9，越大越接近无损（越吃带宽）；默认 6，见 core/rfb.js _qualityLevel。 */
    qualityLevel: number
    /** 0-9，zlib 压缩力度，不影响画质、只影响传输体积/CPU，默认 2。 */
    compressionLevel: number
    disconnect(): void
    focus(): void
    blur(): void
    addEventListener<K extends keyof RFBEventMap>(
      type: K,
      listener: (event: RFBEventMap[K]) => void,
    ): void
    removeEventListener<K extends keyof RFBEventMap>(
      type: K,
      listener: (event: RFBEventMap[K]) => void,
    ): void
  }
}
