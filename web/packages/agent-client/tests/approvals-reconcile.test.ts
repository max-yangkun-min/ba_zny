import { expect, it, vi } from 'vitest'
import { BladeClient } from '../src/blade-client'
import { reconcileApprovals, type ActionApproval } from '../src/resources/approvals'

const approval = (id: string, revision = 1, state: ActionApproval['state'] = 'pending', session = 's') => ({ id, revision, state, call: { session } }) as ActionApproval

it('reconciles omitted watched actions through exact authenticated GET without rereading listed rows', async () => {
  const requests: { url: string; authorization: string | null }[] = []
  const old = approval('old')
  const current = approval('current')
  const latest = approval(old.id, 4, 'succeeded')
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, authorization: new Headers(init?.headers).get('authorization') })
    return new Response(JSON.stringify(new URL(url).pathname.endsWith('/old') ? latest : [current]), { headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const client = new BladeClient({ baseUrl: 'https://ba.test', token: 'host-token', tokenStorage: 'memory', fetchImpl })
  expect(await reconcileApprovals(client.approvals, [current, old, old], 's')).toEqual([current, latest])
  expect(requests.map(r => new URL(r.url).pathname)).toEqual(['/api/action-approvals', '/api/action-approvals/old'])
  expect(requests.every(r => r.authorization === 'Bearer host-token')).toBe(true)
})

it('keeps session scope and never rolls a watched action back on an older exact snapshot', async () => {
  const previous = approval('old', 4)
  const get = vi.fn(async () => approval(previous.id, 3))
  const api = { list: vi.fn(async () => []), get }
  expect(await reconcileApprovals(api, [approval('elsewhere', 1, 'pending', 'other'), previous], 's')).toEqual([previous])
  expect(get).toHaveBeenCalledTimes(1)
  expect(get).toHaveBeenCalledWith(previous.id)
})
