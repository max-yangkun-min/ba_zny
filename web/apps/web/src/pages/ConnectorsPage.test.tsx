// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
const mocks=vi.hoisted(()=>({read:vi.fn(),update:vi.fn()}))
const connector={name:"connector.personal.crm",display_name:"客户系统",description:"查询客户"}
const client={connectors:mocks}
vi.mock("@/agent",()=>({useBladeClient:()=>client,useAuthStore:(select:(state:{user:{is_admin:boolean}})=>unknown)=>select({user:{is_admin:false}})}))
vi.mock("wouter",()=>({useLocation:()=>["/connectors",vi.fn()]}))
vi.mock("@blade-hq/agent-react/internal",()=>({AccountConnectors:({onEdit}:{onEdit:(value:typeof connector)=>void})=><button type="button" onClick={()=>onEdit(connector)}>编辑客户</button>}))
vi.mock("@/lib/connector-conversation",()=>({startConnectorConversation:vi.fn()}))
import { ConnectorsPage } from "./ConnectorsPage"
let root:Root
let container:HTMLDivElement
beforeEach(async()=>{
 vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true)
 Object.defineProperties(HTMLDialogElement.prototype,{showModal:{configurable:true,value:vi.fn()},close:{configurable:true,value:vi.fn()}})
 mocks.read.mockResolvedValue({url:"https://crm.example/mcp"})
 mocks.update.mockResolvedValue({name:connector.name})
 container=document.createElement("div");document.body.append(container);root=createRoot(container)
 await act(async()=>root.render(<ConnectorsPage/>))
 await click("编辑客户")
})
afterEach(async()=>{await act(async()=>root?.unmount());container?.remove();vi.restoreAllMocks();vi.clearAllMocks();vi.unstubAllGlobals()})
async function click(label:string){const button=Array.from(container.querySelectorAll("button")).find(button=>button.textContent===label);expect(button).toBeTruthy();await act(async()=>button!.click())}
async function change(input:HTMLInputElement,value:string){await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value);input.dispatchEvent(new Event("input",{bubbles:true}))})}
async function save(){await act(async()=>container.querySelector("form")!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})))}
it("只改名称时省略已有地址，不发起远程重新发现",async()=>{
 await change(container.querySelector('dialog input:not([type])')!,"新名称")
 await save()
 expect(mocks.update).toHaveBeenCalledWith(connector.name,{display_name:"新名称",description:"查询客户"})
})
it("更换地址时明确原密钥不沿用，仍允许无需密钥的服务",async()=>{
 await change(container.querySelector('input[type="url"]')!,"https://new.example/mcp")
 expect(container.querySelector('input[type="password"]')?.getAttribute("placeholder")).toContain("新服务的密钥")
 expect(container.textContent).toContain("更换地址不会沿用原密钥")
 await save()
 expect(mocks.update).toHaveBeenCalledWith(connector.name,{display_name:"客户系统",description:"查询客户",url:"https://new.example/mcp"})
})
