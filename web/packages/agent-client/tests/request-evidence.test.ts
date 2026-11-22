import { describe, expect, it } from 'vitest'
import { BladeClient } from '../src/index'

describe('request consumption evidence', () => {
  for (const value of [{ requestId: 'request', status: 'unknown' }, { nodes: [] }, null, { requestId: 'other', status: 'not_found' }, { requestId: 'request', status: 'consumed' }, { requestId: 'request', status: 'not_found', executionId: 'run' }]) {
    it(`rejects incomplete or old history contract ${JSON.stringify(value)}`, async () => {
      const client = new BladeClient({ baseUrl: 'https://ba.test', tokenStorage: 'memory', fetchImpl: async () => Response.json(value) })
      await expect(client.sessions.getRequestEvidence('s1', 'request')).rejects.toThrow('Invalid request history evidence')
    })
  }
  it('passes through failed pre-LLM evidence with its original execution', async () => {
    const evidence = { requestId: 'request', status: 'consumed', executionId: 'run', pre_llm_rejected: true }
    const client = new BladeClient({ baseUrl: 'https://ba.test', tokenStorage: 'memory', fetchImpl: async () => Response.json(evidence) })
    await expect(client.sessions.getRequestEvidence('s1', 'request')).resolves.toEqual(evidence)
  })
  it('uses original session/request identity and passes cancellation to the authenticated client', async () => {
    const signal = new AbortController().signal
    const client = new BladeClient({ baseUrl: 'https://ba.test', token: 'token', tokenStorage: 'memory', fetchImpl: async (url, init) => {
      expect(String(url)).toBe('https://ba.test/api/sessions/session%2F1/history?request_id=request%2F1')
      expect(init?.signal).toBe(signal)
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer token')
      return Response.json({ requestId: 'request/1', status: 'consumed', executionId: 'run' })
    } })
    await expect(client.sessions.getRequestEvidence('session/1', 'request/1', { signal })).resolves.toEqual({ requestId: 'request/1', status: 'consumed', executionId: 'run' })
  })
})
