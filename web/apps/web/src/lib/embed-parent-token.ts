/**
 * 嵌在父页面里时，收下 blade-embed-token，只放内存。
 * 给同源 /api 和 /socket.io 补 Authorization: Bearer。不写 Cookie，也不写入 localStorage。
 *
 * 浏览器直接打开的文件、图片、音视频地址不带这个头。
 * 这些地址在 BladeClient.buildAuthedUrl 生成时补一次查询参数 token。
 * 普通 JSON /api 不走这里，票不写进那些 URL。
 */

let token = ""

const FILE_DOWNLOAD = [
  /^\/api\/sessions\/[^/]+\/files\/.+/,
  /^\/api\/sessions\/[^/]+\/download-dir\/.+/,
  /^\/api\/sessions\/[^/]+\/serve\/.+/,
  /^\/api\/sessions\/[^/]+\/export$/,
  /^\/api\/rooms\/[^/]+\/files\/.+/,
  /^\/api\/home\/cases\/[^/]+\/files\/[^/]+$/,
  /^\/api\/home\/cases\/[^/]+\/cover$/,
  /^\/api\/app-dev\/templates\/.+\/media\/.+/,
]
let resolveToken: (value: string) => void = () => {}
let tokenReady = new Promise<string>((resolve) => {
  resolveToken = resolve
})

function acceptToken(value: string) {
  const next = value.trim().replace(/^Bearer\s+/i, "").replace(/^"(.*)"$/, "$1").trim()
  if (!next || !/^[\x21-\x7e]+$/.test(next)) return
  token = next
  resolveToken(next)
}

function isSameOriginApi(value: string): boolean {
  try {
    const url = new URL(value, window.location.href)
    if (url.origin !== window.location.origin) return false
    return url.pathname === "/api"
      || url.pathname.startsWith("/api/")
      || url.pathname === "/socket.io"
      || url.pathname.startsWith("/socket.io/")
  } catch {
    return false
  }
}

function withBearer(headers: HeadersInit | undefined, value: string): Headers {
  const next = new Headers(headers || undefined)
  next.set("Authorization", `Bearer ${value}`)
  return next
}

export function installEmbedParentToken() {
  if (window.parent === window) return
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return
    const data = event.data as { type?: unknown; token?: unknown } | null
    if (!data || data.type !== "blade-embed-token" || typeof data.token !== "string") return
    acceptToken(data.token)
  })

  const nativeFetch = window.fetch.bind(window)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = input instanceof Request ? input.url : String(input)
    if (!isSameOriginApi(requestUrl)) return nativeFetch(input, init)
    const send = (value: string) => {
      if (input instanceof Request) {
        return nativeFetch(new Request(input, { ...init, headers: withBearer(init?.headers ?? input.headers, value) }))
      }
      return nativeFetch(input, { ...init, headers: withBearer(init?.headers, value) })
    }
    return token ? send(token) : tokenReady.then(send)
  }

  const nativeOpen = XMLHttpRequest.prototype.open
  const nativeSend = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest & { __bladeEmbedApi?: boolean }) {
    this.__bladeEmbedApi = isSameOriginApi(String(arguments[1] ?? ""))
    return nativeOpen.apply(this, arguments as unknown as Parameters<typeof nativeOpen>)
  }
  XMLHttpRequest.prototype.send = function (this: XMLHttpRequest & { __bladeEmbedApi?: boolean }, body?: Document | XMLHttpRequestBodyInit | null) {
    if (!this.__bladeEmbedApi) return nativeSend.call(this, body)
    const xhr = this
    const send = (value: string) => {
      try {
        xhr.setRequestHeader("Authorization", `Bearer ${value}`)
        nativeSend.call(xhr, body)
      } catch {
        // 请求已经结束或被取消时不再补头。
      }
    }
    if (token) send(token)
    else void tokenReady.then(send)
  }
}

const wrappedClients = new WeakSet<object>()

/** 只给文件、图片、音视频下载地址补查询参数 token。已有 token 或不是这些地址时原样返回。 */
export function withEmbedDownloadToken(href: string, ticket = token): string {
  if (!ticket || !href) return href
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return href
  }
  if (typeof window !== "undefined" && url.origin !== window.location.origin) return href
  if (url.searchParams.has("token")) return href
  if (!FILE_DOWNLOAD.some((pattern) => pattern.test(url.pathname))) return href
  url.searchParams.set("token", ticket)
  return url.toString()
}

type DownloadUrlClient = {
  buildAuthedUrl(path: string): string
}

/** 接到现成的地址生成函数上，每个客户端只包一次。 */
export function installEmbedDownloadToken(client: DownloadUrlClient): void {
  if (wrappedClients.has(client)) return
  wrappedClients.add(client)
  const native = client.buildAuthedUrl.bind(client)
  client.buildAuthedUrl = (path: string) => withEmbedDownloadToken(native(path))
}
