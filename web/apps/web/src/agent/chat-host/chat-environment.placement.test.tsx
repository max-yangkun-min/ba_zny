// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { useChatEnvironment } from "@blade-hq/agent-react/internal"
import { originalProfile } from "../test/pack-profile-fixture"
import { usePackProfileStore } from "../stores/pack-profile-store"
const captured=vi.hoisted(()=>{
 Object.defineProperty(window,"matchMedia",{value:()=>({matches:false,addEventListener:()=>{}})})
 return {placement:undefined as unknown}
})
vi.mock("../hooks/use-pack-action",()=>({usePackAction:()=>()=>{}}))
vi.mock("../stores/session-store",()=>({useSessionStore:(select:(state:{activeSessionId:string})=>unknown)=>select({activeSessionId:"ordinary"})}))
vi.mock("@blade-hq/agent-react/rich-input",()=>({ChatInput:(props:{controlPlacement:unknown})=>{captured.placement=props.controlPlacement;return <p>会话输入框</p>}}))
vi.mock("./markdown-environment",()=>({markdownEnvironment:{}}))
vi.mock("./ReasoningMarkdown",()=>({ReasoningMarkdown:()=>null}))
vi.mock("./ResourceIframe",()=>({ResourceIframe:()=>null}))
vi.mock("../components/chat/DeveloperMessageList",()=>({DeveloperMessageList:()=>null}))
import { ChatRuntimeEnvironment, withChatRuntimeEnvironment } from "./chat-environment"
function SessionComposer(){const Composer=useChatEnvironment().Composer!;return <Composer onSend={()=>true} onStop={()=>{}} isStreaming={false}/>}
it("injects profile placement at the Web runtime composer for ordinary and factory sessions",async()=>{
 ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT=true
 const p=originalProfile();const controls=p.regions.composer;p.regions.composer=controls.filter(c=>["composer.upload","composer.reference","composer.voice","composer.send"].includes(c.id));p.regions["composer.more"]=controls.filter(c=>["composer.model","composer.mode","composer.workspace"].includes(c.id));usePackProfileStore.setState({profile:p})
 const div=document.createElement("div");document.body.append(div);const root=createRoot(div)
 try {
  await act(async()=>root.render(<ChatRuntimeEnvironment><SessionComposer/></ChatRuntimeEnvironment>))
  expect(captured.placement).toEqual({direct:["upload","reference","voice"],more:["model","mode","workspace"]})
  const Factory=withChatRuntimeEnvironment(SessionComposer)
  await act(async()=>root.render(<Factory/>));expect(captured.placement).toEqual({direct:["upload","reference","voice"],more:["model","mode","workspace"]})
  const next=originalProfile()
  next.regions.composer=p.regions.composer.filter(c=>c.id!=="composer.voice")
  next.regions["composer.more"]=[...p.regions["composer.more"], {
    id:"unit.start", title:"提问", regions:["composer.more"], pack:"unit", kind:"action", action:{type:"new_chat"},
  }]
  await act(async()=>usePackProfileStore.setState({profile:next}));expect(captured.placement).toMatchObject({direct:["upload","reference"],more:["model","mode","workspace"],extra:[{id:"unit.start",region:"more",index:3}]})
 }finally{act(()=>root.unmount());div.remove()}
})
