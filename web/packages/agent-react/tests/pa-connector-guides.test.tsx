import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import type { ComponentType } from "react"

const hostModule = "../../../../apps/personal-agent/tests/settings-panel-host"
const { SettingsPanelTestHost } = await vi.importActual<{SettingsPanelTestHost: ComponentType}>(hostModule)
const calls = vi.hoisted(() => ({rules:vi.fn(),questionnaire:vi.fn(),save:vi.fn(),update:vi.fn(),connectors:vi.fn()}))
vi.mock("../../../../apps/personal-agent/web/api",()=>({api:{
 rules:{query:calls.rules},connectorQuestionnaire:{query:calls.questionnaire},saveConnectorQuestionnaire:{mutate:calls.save},updateRule:{mutate:calls.update},
 connectors:{query:calls.connectors},
},time:(value:string)=>value,request:vi.fn()}))
vi.mock("../../../../apps/personal-agent/web/ModelSettings",()=>({ModelSettings:()=>null}))
vi.mock("../../../../apps/personal-agent/web/AttentionSettings",()=>({AttentionSettings:()=>null}))
beforeEach(()=>{
 vi.clearAllMocks()
 calls.rules.mockResolvedValue({rules:[{id:'my-rule',text:'工作日请勿打扰',source:null},{id:'feishu-rule',text:'飞书回复简洁',source:'connector.builtin.feishu'}]})
 calls.questionnaire.mockResolvedValue({
  definition:{questions:[{id:'style',title:'回复风格',topic:'回复风格',default:'brief',options:[{value:'brief',label:'简洁'}]}]},
  answers:{style:{value:'brief'}},rules:[],obsoleteRules:[],reactionError:null,
 })
 calls.save.mockResolvedValue({failures:[],removedRules:[]})
 calls.update.mockResolvedValue({})
 calls.connectors.mockResolvedValue({connectors:[]})
})

it.each([{rules:[]},{rules:[{id:'my-rule',text:'工作日请勿打扰',source:null}]}])('已连接旧用户没有飞书规则时仍能主动重新设置：%j',async({rules})=>{
 calls.rules.mockResolvedValue({rules})
 calls.connectors.mockResolvedValue({connectors:[{name:'connector.builtin.feishu',available:true,connection:{status:'connected'}}]})
 render(<SettingsPanelTestHost />)
 await act(async()=>fireEvent.click(screen.getByRole('button',{name:'规则'})))
 const restart=await screen.findByRole('button',{name:'重新设置'})
 expect(calls.save).not.toHaveBeenCalled()
 await act(async()=>fireEvent.click(restart))
 await act(async()=>fireEvent.click(await screen.findByRole('button',{name:'保存设置'})))
 await screen.findByText('已保存')
 expect(calls.save).toHaveBeenCalledExactlyOnceWith({name:'connector.builtin.feishu',answers:{style:{value:'brief'}}})
})

it('未连接且没有飞书规则时不显示重新设置入口',async()=>{
 calls.rules.mockResolvedValue({rules:[]})
 calls.connectors.mockResolvedValue({connectors:[{name:'connector.builtin.feishu',available:true,connection:{status:'disconnected'}}]})
 render(<SettingsPanelTestHost />)
 await act(async()=>fireEvent.click(screen.getByRole('button',{name:'规则'})))
 await screen.findByText('还没有规则。告诉助手你的习惯，它会记下来。')
 expect(screen.queryByRole('button',{name:'重新设置'})).toBeNull()
 expect(calls.save).not.toHaveBeenCalled()
})
it('按来源分组；设置保存失败可重试，成功后关闭表单并保留规则来源',async()=>{
 calls.connectors.mockResolvedValue({connectors:[{name:'connector.builtin.feishu',available:true,connection:{status:'connected'}}]})
 render(<SettingsPanelTestHost />)
 await act(async()=>fireEvent.click(screen.getByRole('button',{name:'规则'})))
 await screen.findByText('飞书回复简洁')
 const mine=screen.getByRole('heading',{name:'我的规则'}).closest('section')!
 const feishu=screen.getByRole('heading',{name:'飞书'}).closest('section')!
 expect(within(mine).getByText('工作日请勿打扰')).toBeTruthy()
 expect(within(mine).queryByRole('button',{name:'重新设置'})).toBeNull()
 expect(within(feishu).getByText('飞书回复简洁')).toBeTruthy()
 calls.save.mockRejectedValueOnce(new Error('请先连接飞书，再重新设置'))
 await act(async()=>fireEvent.click(within(feishu).getByRole('button',{name:'重新设置'})))
 await act(async()=>fireEvent.click(await screen.findByRole('button',{name:'保存设置'})))
 await screen.findByRole('alert')
 expect(screen.queryByText('已保存')).toBeNull()
 await act(async()=>fireEvent.click(screen.getByRole('button',{name:'保存设置'})))
 await screen.findByText('已保存')
 expect(calls.save).toHaveBeenLastCalledWith({name:'connector.builtin.feishu',answers:{style:{value:'brief'}}})
 // Editing the text leaves source intact by omitting the optional source field.
 await act(async()=>fireEvent.click(within(feishu).getByRole('button',{name:'修改'})))
 await act(async()=>fireEvent.change(screen.getByRole('textbox',{name:'修改规则'}),{target:{value:'飞书回复正式'}}))
 await act(async()=>fireEvent.click(screen.getByRole('button',{name:'保存'})))
 expect(calls.update).toHaveBeenCalledWith({ruleId:'feishu-rule',text:'飞书回复正式'})
})
