// @vitest-environment jsdom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { originalProfile } from "@/agent/test/pack-profile-fixture"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
vi.mock("@/pages/HomePage", () => ({ HomePage: () => <textarea aria-label="首页草稿" defaultValue="" /> }))
vi.mock("./UnifiedShell",()=>({UnifiedShell:({children}:{children:ReactNode})=><section data-shell>{children}</section>}))
vi.mock("@/hooks/use-is-mobile",()=>({useIsMobile:()=>false}))
vi.mock("wouter", async () => ({...await vi.importActual<typeof import("wouter")>("wouter"), Redirect: ({ to }: { to: string }) => <p data-redirect={to}>进入页面</p> }))
import { ShellFrame } from "./ShellFrame"
import { StyleLandingRoute } from "./StyleLandingRoute"
let container: HTMLDivElement; let root: Root
beforeEach(async()=>{
 ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
 window.history.replaceState(null,"","/?sample=1");usePackProfileStore.setState({profile:null})
 container=document.createElement("div");document.body.append(container);root=createRoot(container)
 await act(async()=>root.render(<ShellFrame><StyleLandingRoute /></ShellFrame>))
})
afterEach(()=>{act(()=>root.unmount());container.remove();window.history.replaceState(null,"","/")})
async function profile(href:string){const p=originalProfile();p.landing={component:"",href};await act(async()=>usePackProfileStore.setState({profile:p}))}
it("keeps the mounted home and draft when a late profile lands at chat",async()=>{
 expect(container.querySelector("[data-shell]")).not.toBeNull()
 const input=container.querySelector("textarea")!;input.value="未发送草稿";input.dataset.attachment="未发送附件"
 await profile("/chat")
 expect(container.querySelector("textarea")).toBe(input);expect(input.value).toBe("未发送草稿");expect(input.dataset.attachment).toBe("未发送附件")
 expect(container.querySelector("[data-redirect]")).toBeNull()
})
it("follows an untouched late non-home landing and preserves the query",async()=>{
 await profile("/group-chat");expect(container.querySelector("[data-redirect]")?.getAttribute("data-redirect")).toBe("/group-chat?sample=1")
})
it.each(["input","pointerdown"])("keeps home after %s interaction when another landing arrives",async(event)=>{
 const input=container.querySelector("textarea")!;input.value="已经开始输入"
 act(()=>input.dispatchEvent(new Event(event,{bubbles:true})))
 await profile("/group-chat");expect(container.querySelector("textarea")).toBe(input);expect(input.value).toBe("已经开始输入")
})
