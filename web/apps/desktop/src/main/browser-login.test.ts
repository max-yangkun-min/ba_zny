import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { BrowserLogin } from './browser-login'

const origin = 'https://agent.example'

describe('main-process browser login', () => {
  it.each(['ba', 'pa'] as const)('%s uses a fresh loopback and exchanges only after matching state', async product => {
    const request = vi.fn(async (path: string, body: Record<string, string>) => {
      if (path === '/api/auth/start') {
        const url = new URL('/api/auth/sdk/authorize', origin)
        for (const [k, v] of Object.entries({ ...body, state: 'pa-owned-state' })) url.searchParams.set(k, v)
        return { url: url.href, state: 'pa-owned-state' }
      }
      return { ok: true }
    })
    let callback = ''
    let state = ''
    let challenge = ''
    await new BrowserLogin().start({ product, serverUrl: origin, request,
      open: async value => {
        const url = new URL(value)
        callback = url.searchParams.get('callback_uri')!
        state = url.searchParams.get('state')!
        challenge = url.searchParams.get('code_challenge')!
        expect(callback).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
        expect((await fetch(`${callback}?state=wrong&status=success&code=bad`)).status).toBe(400)
        expect((await fetch(new URL('/other', callback))).status).toBe(404)
        expect((await fetch(`${callback}?${new URLSearchParams({ state, status: 'success', code: 'one-time-code' })}`)).status).toBe(200)
      },
    })
    const [path, body] = request.mock.calls.at(-1)!
    expect(path).toBe(product === 'ba' ? '/api/auth/sdk/desktop-session' : '/api/auth/complete')
    expect(body).toMatchObject({ state, desktop_app: product, callback_uri: callback, code: 'one-time-code' })
    expect(createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(challenge)
    await expect(fetch(callback)).rejects.toThrow()
  })

  it.each(['cancel', 'timeout', 'open-failure', 'denied'] as const)('%s closes the listener and allows retry', async failure => {
    const login = new BrowserLogin()
    const request = vi.fn(async () => ({}))
    let callback = ''
    if (failure === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await expect(login.start({ product: 'ba', serverUrl: origin, request, open: async value => {
        const url = new URL(value)
        callback = url.searchParams.get('callback_uri')!
        if (failure === 'cancel') login.cancel()
        if (failure === 'timeout') vi.advanceTimersByTime(300000)
        if (failure === 'open-failure') throw new Error('cannot open browser')
        if (failure === 'denied') await fetch(`${callback}?${new URLSearchParams({ state: url.searchParams.get('state')!, status: 'denied' })}`)
      } })).rejects.toThrow()
      expect(request).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
    await expect(fetch(callback)).rejects.toThrow()
    await expect(login.start({ product: 'ba', serverUrl: origin, request, open: async () => { throw new Error('retry reached browser') } })).rejects.toThrow('retry reached browser')
  })
})
