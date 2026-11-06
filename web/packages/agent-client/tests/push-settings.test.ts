import { expect, it, vi } from 'vitest'
import { BladeClient } from '../src/blade-client'
it('reads and partially updates push settings through authenticated BA transport with cancellation', async () => {
 const view = {available:true,connection_id:'sw-current',items:[],ack_reaction:true,ack_reaction_available:false}
 const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-only')
  return Response.json(view)
 })
 const client = new BladeClient({baseUrl:'https://ba.test',token:'test-only',fetchImpl})
 const controller = new AbortController()
 expect(await client.connectors.pushSettings('connector.builtin.feishu',{signal:controller.signal})).toEqual(view)
 expect(await client.connectors.setPushSettings('connector.builtin.feishu', {group_digest:'1h'}, {signal:controller.signal})).toEqual(view)
 expect(String(fetchImpl.mock.calls[1][0])).toBe('https://ba.test/api/connectors/connector.builtin.feishu/push-settings')
 expect(fetchImpl.mock.calls[1][1]).toMatchObject({method:'PUT',body:'{"group_digest":"1h"}',signal:controller.signal})
})

it('pins a write to the connection shown to the caller', async () => {
 const fetchImpl=vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({available:true,connection_id:'current',items:[]}))
 const client=new BladeClient({baseUrl:'https://ba.test',token:'test-only',fetchImpl})
 await client.connectors.setPushSettings('connector.builtin.feishu',{group_digest:'1h'},{expectedConnectionId:'previous'})
 expect(String(fetchImpl.mock.calls[0][0])).toContain('?expected_connection_id=previous')
})

it('returns unavailable capabilities normally for reads and writes, but rejects actual service failures', async () => {
 let failed=false
 const unavailable={available:false,reason:'当前未提供推送频率设置'}
 const client=new BladeClient({baseUrl:'https://ba.test',token:'test-only',fetchImpl:async()=>Response.json(failed?{detail:'服务暂不可用'}:unavailable,{status:failed?503:200})})
 expect(await client.connectors.pushSettings('connector.builtin.github')).toEqual(unavailable)
 expect(await client.connectors.setPushSettings('connector.builtin.github',{})).toEqual(unavailable)
 failed=true
 await expect(client.connectors.pushSettings('connector.builtin.feishu')).rejects.toMatchObject({status:503})
})

it('preserves gateway boolean partial updates and mixed changes',async()=>{
 const calls:RequestInit[]=[]
 const client=new BladeClient({baseUrl:'https://ba.test',token:'test-only',fetchImpl:async(_url,init)=>{calls.push(init!);return Response.json({available:true,connection_id:'sw-current',items:[],ack_reaction:true,ack_reaction_available:false})}})
 await client.connectors.setPushSettings('connector.builtin.feishu',{ack_reaction:true})
 await client.connectors.setPushSettings('connector.builtin.feishu',{ack_reaction:false,personal:'5m'})
 expect(JSON.parse(calls[0].body as string)).toEqual({ack_reaction:true})
 expect(JSON.parse(calls[1].body as string)).toEqual({ack_reaction:false,personal:'5m'})
})
