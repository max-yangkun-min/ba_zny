import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

export interface LoginProof {
  state: string
  code_verifier: string
  desktop_app: 'ba' | 'pa'
  callback_uri: string
}

/** One short-lived loopback listener, owned by the desktop main process. */
export class BrowserLogin {
  private active?: AbortController

  cancel(): void {
    this.active?.abort(new Error('已取消登录'))
  }

  async start(options: {
    product: 'ba' | 'pa'
    serverUrl: string
    request(path: string, body: object, signal: AbortSignal): Promise<unknown>
    open(url: string): Promise<void>
  }): Promise<void> {
    if (this.active) throw new Error('正在等待登录，请先取消')
    const controller = new AbortController()
    this.active = controller
    const { signal } = controller
    const timer = setTimeout(() => controller.abort(new Error('登录超时，请重试')), 300000)
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    let state = randomBytes(24).toString('hex')
    let callback = ''
    let accept!: (code: string) => void
    let reject!: (error: Error) => void
    const result = new Promise<string>((resolve, fail) => { accept = resolve; reject = fail })
    // The result may reject while start/open is still awaiting network IO.
    void result.catch(() => undefined)
    const listener = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      res.setHeader('Referrer-Policy', 'no-referrer')
      let url: URL
      try { url = new URL(req.url ?? '/', callback) }
      catch { res.writeHead(400).end('登录请求无效'); return }
      if (req.method !== 'GET' || req.headers.host !== new URL(callback).host || url.pathname !== '/auth/callback') {
        res.writeHead(404).end('未找到页面'); return
      }
      if (signal.aborted || url.searchParams.get('state') !== state) {
        res.writeHead(400).end('登录请求不匹配，请返回客户端重试'); return
      }
      const code = url.searchParams.get('code')
      if (url.searchParams.get('status') !== 'success' || !code || code.length > 512) {
        res.end('登录未完成，请返回客户端重试')
        reject(new Error(url.searchParams.get('status') === 'denied' ? '你取消了登录' : '登录未完成，请重试'))
        return
      }
      res.end('授权已收到，请返回客户端查看登录结果。')
      accept(code)
    })
    signal.addEventListener('abort', () => {
      listener.close()
      listener.closeAllConnections()
      reject(signal.reason)
    }, { once: true })
    try {
      await new Promise<void>((resolve, fail) => {
        listener.once('error', fail)
        listener.listen(0, '127.0.0.1', resolve)
      })
      const address = listener.address()
      if (!address || typeof address === 'string') throw new Error('无法接收登录结果，请重试')
      callback = `http://127.0.0.1:${address.port}/auth/callback`
      signal.throwIfAborted()
      const origin = new URL(options.serverUrl).origin
      let authorize: URL
      if (options.product === 'pa') {
        const started = await options.request('/api/auth/start', {
          desktop_app: 'pa', callback_uri: callback, code_challenge: challenge,
        }, signal) as { url: string; state: string }
        state = started.state
        authorize = new URL(started.url)
      } else {
        authorize = new URL('/api/auth/sdk/authorize', origin)
        for (const [key, value] of Object.entries({ client_origin: origin, state, desktop_app: 'ba', callback_uri: callback, code_challenge: challenge })) authorize.searchParams.set(key, value)
      }
      if (!['http:', 'https:'].includes(authorize.protocol) || authorize.username || authorize.password) throw new Error('登录服务地址无效')
      signal.throwIfAborted()
      await options.open(authorize.href)
      const code = await result
      signal.throwIfAborted()
      const proof: LoginProof = { state, code_verifier: verifier, desktop_app: options.product, callback_uri: callback }
      await options.request(options.product === 'ba' ? '/api/auth/sdk/desktop-session' : '/api/auth/complete', {
        ...proof, code, ...(options.product === 'ba' ? { client_origin: origin } : {}),
      }, signal)
      signal.throwIfAborted()
    } finally {
      clearTimeout(timer)
      listener.close()
      listener.closeAllConnections()
      if (this.active === controller) this.active = undefined
    }
  }
}
