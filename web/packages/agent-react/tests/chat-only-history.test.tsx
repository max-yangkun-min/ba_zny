import { act, render, waitFor } from "@testing-library/react"
import { expect, it } from "vitest"
import { AgentSession, latestPostChatFollowup } from "@blade-hq/agent-client/internal"
import { BladeProvider } from "../src/context"
import { LiteMessageList } from "../src/chat/LiteMessageList"
import { ChatEnvironmentProvider, type UseChatVirtualizer } from "../src/chat/runtime/environment"
import { makeFakeClient, makeTurn } from "./helpers"

it("lite renders the same final text, results and suggestions after live turn events and history", async () => {
  const user = makeTurn({role:"user",blocks:[{type:"text",content:"生成报告"}]})
  const answer = makeTurn({id:"answer",turn_id:"answer",role:"assistant",blocks:[{type:"text",content:"报告已生成。"}],post_chat_followup:{assistant_entry_id:"answer",recaption:"季度数据已整理",suggestions:["继续生成演示稿"],feedback_eligible:false,feedback_scope:"latest_result",final_artifacts:[{kind:"link",target:"https://example.com/report",label:"季度报告"}]}})
  const live = AgentSession.fromTurns("s",[user])
  act(()=>{live._handleTurnStart({...answer,status:"streaming",blocks:[]});live._handleTurnEnd(answer)})
  const history = AgentSession.fromTurns("s",[user,answer])
  const useVirtualizer:UseChatVirtualizer=options=>({getVirtualItems:()=>Array.from({length:options.count},(_,index)=>({key:options.getItemKey(index),index,start:index*100,size:100})),getTotalSize:()=>options.count*100,measureElement:()=>{},scrollToIndex:()=>{},getOffsetForIndex:()=>[0,"start"]})
  const show=(session:AgentSession)=>{
    const messages=session.getState().messages
    return render(<BladeProvider client={makeFakeClient({session})}><ChatEnvironmentProvider value={{useVirtualizer}}><LiteMessageList sessionId="s" messages={messages} followup={latestPostChatFollowup(session.getState().turns)} isViewer={false} isLoadingHistory={false}/></ChatEnvironmentProvider></BladeProvider>)
  }
  const first=show(live)
  await waitFor(()=>expect(first.getByRole("link",{name:/季度报告/})).toBeTruthy())
  const text=first.container.textContent;first.unmount()
  const second=show(history)
  await waitFor(()=>expect(second.getByRole("link",{name:/季度报告/})).toBeTruthy())
  expect(second.container.textContent).toBe(text)
  expect(second.getByText("报告已生成。")).toBeTruthy()
  expect(second.getByText("继续生成演示稿")).toBeTruthy()
})
