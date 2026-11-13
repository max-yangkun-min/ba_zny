import { describe, expect, it, vi } from 'vitest'
import { BladeClient } from '../src/blade-client'

describe('backend provenance transport', () => {
  it('binds the immutable request/session identity using the client bearer', async () => {
    const requests: { url: string; init: RequestInit }[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init: init ?? {} })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const client = new BladeClient({ baseUrl: 'https://ba.test', token: 'backend-only-token', tokenStorage: 'memory', fetchImpl })
    await client.actionOrigins.bind('session', 'frozen-request', ['command'], [{ id: 'command', kind: 'external', material: 'trigger excerpt' }])
    expect(requests.map(r => new URL(r.url).pathname)).toEqual(['/api/action-origins/bind'])
    expect(JSON.parse(requests[0].init.body as string)).toEqual({ session_id: 'session', request_id: 'frozen-request', origin_ids: ['command'], origins: [{ id: 'command', kind: 'external', material: 'trigger excerpt' }] })
    expect(new Headers(requests[0].init.headers).get('authorization')).toBe('Bearer backend-only-token')
  })
})
