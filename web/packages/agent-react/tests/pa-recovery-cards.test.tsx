import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ComponentType } from 'react'
const hostModule='../../../../apps/personal-agent/tests/connector-card-host'
const {ConnectorCardTestHost}=await vi.importActual<{ConnectorCardTestHost:ComponentType<{name:string;label:string}>}>(hostModule)
const calls=vi.hoisted(()=>({card:vi.fn(),connector:vi.fn(),read:vi.fn(),act:vi.fn()}))
vi.mock('../../../../apps/personal-agent/web/api',()=>({api:{connectorCard:{query:calls.card},connector:{query:calls.connector},connectorDeviceAuthorization:{query:calls.read},authorizeDeviceConnector:{mutate:calls.act}}}))
vi.mock('../../../../apps/personal-agent/web/Browser',()=>({BrowserPanel:()=>null}))
const name='connector.builtin.feishu'
beforeEach(()=>{
 vi.clearAllMocks()
 calls.card.mockResolvedValue({name,completed:false,ready:false,status:'auth_required',authorizationRequired:true,capabilities:['calendar'],mode:'automatic',identity:'user',scopes:[],authorizationDescription:'助手需要你同意，才能查看你的飞书日历。'})
 calls.connector.mockResolvedValue({name,deviceAuthorization:true,connection:{status:'connected'},config:{}})
 calls.read.mockResolvedValue({phase:'user',app_id:'app',connection_id:'connection',enabled:true,capabilities:[{id:'calendar',name:'查看你的飞书日历',identity:'user',status:'user_auth_required',scopes:[],limitations:[]}],authorization_url:'https://accounts.feishu.cn/oauth?code=keep',current_step:{message:'请扫码确认本人授权：助手需要你本人同意，才能以你的身份读取消息、搜索联系人'},authorization_result:{status:'waiting',mode:'automatic',capabilities:['calendar'],missing_permissions:[]}})
})
async function openCard(label='补充授权') {
 render(<ConnectorCardTestHost name={name} label="飞书补充授权" />)
 const open=await screen.findByRole('button',{name:label});await waitFor(()=>expect((open as HTMLButtonElement).disabled).toBe(false));fireEvent.click(open)
}
it('PA 暂时取消只关闭弹窗，不取消飞书链接',async()=>{
 await openCard();fireEvent.click(await screen.findByRole('button',{name:'暂时取消'}))
 await waitFor(()=>expect(screen.queryByTitle('飞书授权二维码')).toBeNull());expect(calls.act).not.toHaveBeenCalled()
})
it('PA 弹窗按卡片能力覆盖上游通用说明',async()=>{
 await openCard();await screen.findByText('助手需要你同意，才能查看你的飞书日历。');expect(screen.queryByText(/以你的身份读取消息/)).toBeNull()
})
it('PA manual 只展示后台说明和链接，不读扫码状态',async()=>{
 calls.card.mockResolvedValue({name,completed:false,ready:false,status:'auth_required',authorizationRequired:true,capabilities:['calendar'],mode:'manual',identity:'bot',scopes:[],nextAction:'请管理员在飞书后台开通日历权限',manualURL:'https://open.feishu.cn/app/app/auth'})
 await openCard('查看处理步骤');expect(await screen.findByRole('link',{name:'打开飞书权限管理'})).toBeTruthy()
 expect(screen.queryByTitle('飞书授权二维码')).toBeNull();expect(calls.read).not.toHaveBeenCalled();expect(calls.act).not.toHaveBeenCalled()
})

it('PA 读取到过期的多能力 manual 概览后仍启动本次群成员授权',async()=>{
 calls.card.mockResolvedValue({name,completed:false,ready:false,status:'auth_required',authorizationRequired:true,capabilities:['members'],mode:'automatic',identity:'bot',authorizationDescription:'需应用所有者扫码开通飞书应用权限，让助手能够查看群成员。'})
 calls.read.mockResolvedValue({phase:'expired',app_id:'app',connection_id:'connection',enabled:true,expires_at:1,capabilities:[],authorization_result:{status:'waiting',mode:'manual',capabilities:['members','mail'],missing_permissions:[]}})
 calls.act.mockResolvedValue({phase:'permissions',app_id:'app',connection_id:'connection',enabled:true,authorization_url:'https://open.feishu.cn/page/launcher?user_code=members',authorization_result:{status:'waiting',mode:'automatic',capabilities:['members'],missing_permissions:[]}})
 await openCard()
 await screen.findByTitle('飞书授权二维码')
 expect(calls.act).toHaveBeenCalledExactlyOnceWith({name,messageId:'mail-card-message',action:'authorize',capabilities:['members']})
 expect(screen.getByText('需应用所有者扫码开通飞书应用权限，让助手能够查看群成员。')).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'暂时取消'}))
 expect(screen.queryByTitle('飞书授权二维码')).toBeNull()
})

it('PA 无关有效授权冲突展示说明和重试出口，过期后原卡可启动',async()=>{
 const old={phase:'user',app_id:'app',connection_id:'connection',enabled:true,expires_at:Date.now()/1000+600,authorization_url:'https://accounts.feishu.cn/oauth?code=other',authorization_result:{status:'waiting',mode:'automatic',capabilities:['other'],missing_permissions:[]}}
 calls.read.mockResolvedValue(old)
 calls.act.mockResolvedValueOnce({...old,authorization_url:undefined,error:{code:'AUTHORIZATION_IN_PROGRESS',message:'请先完成上一条授权，或等待其过期，再点击“重新开始本次授权”。',retryable:true,trace_id:''}}).mockResolvedValue({...old,authorization_url:'https://accounts.feishu.cn/oauth?code=calendar',authorization_result:{...old.authorization_result,capabilities:['calendar']}})
 await openCard()
 await screen.findByText(/请先完成上一条授权/)
 expect(screen.queryByTitle('飞书授权二维码')).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'重新开始本次授权'}))
 await screen.findByTitle('飞书授权二维码')
 expect(calls.act).toHaveBeenLastCalledWith({name,messageId:'mail-card-message',action:'authorize',capabilities:['calendar']})
})

it('PA 连接方式读取失败后可在原弹窗重试并展示二维码',async()=>{
 calls.connector.mockRejectedValueOnce(new Error('连接方式读取超时'))
 await openCard()
 await screen.findByText('连接方式读取超时')
 fireEvent.click(screen.getByRole('button',{name:'重新加载'}))
 await screen.findByTitle('飞书授权二维码')
 expect(calls.connector).toHaveBeenCalledTimes(2)
})
