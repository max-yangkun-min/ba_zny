// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
afterEach(()=>{document.body.innerHTML="";vi.useRealTimers();vi.unstubAllGlobals()})
it("hands bearer identity only to the exact Blade iframe after nonce validation",()=>{
 const client=new BladeClient({baseUrl:"https://blade.example",token:"test-only-pat"})
 const frame=document.createElement("iframe");document.body.append(frame)
 const cleanup=client.connectors.bindBrowserAuthorizationFrame(frame,"connector.personal.crm")
 const url=new URL(frame.src)
 expect(frame.src).not.toContain("test-only-pat")
 const send=vi.spyOn(frame.contentWindow!,"postMessage").mockImplementation(()=>{})
 const ready={type:"blade:connector-auth-ready",nonce:url.searchParams.get("handoff")}
 window.dispatchEvent(new MessageEvent("message",{origin:"https://evil.example",source:frame.contentWindow,data:ready}))
 window.dispatchEvent(new MessageEvent("message",{origin:"https://blade.example",source:window,data:ready}))
 window.dispatchEvent(new MessageEvent("message",{origin:"https://blade.example",source:frame.contentWindow,data:{...ready,nonce:"wrong"}}))
 expect(send).not.toHaveBeenCalled()
 window.dispatchEvent(new MessageEvent("message",{origin:"https://blade.example",source:frame.contentWindow,data:ready}))
 expect(send).toHaveBeenCalledExactlyOnceWith({type:"blade:connector-auth-identity",nonce:ready.nonce,token:"test-only-pat"},"https://blade.example")
 window.dispatchEvent(new MessageEvent("message",{origin:"https://blade.example",source:frame.contentWindow,data:ready}))
 expect(send).toHaveBeenCalledTimes(1)
 cleanup()
})
it("expires an unused frame handoff",()=>{
 vi.useFakeTimers()
 const client=new BladeClient({baseUrl:"https://blade.example",token:"test-only-pat"})
 const frame=document.createElement("iframe");document.body.append(frame)
 const cleanup=client.connectors.bindBrowserAuthorizationFrame(frame,"connector.personal.crm")
 const nonce=new URL(frame.src).searchParams.get("handoff")
 const send=vi.spyOn(frame.contentWindow!,"postMessage").mockImplementation(()=>{})
 vi.advanceTimersByTime(60_000)
 window.dispatchEvent(new MessageEvent("message",{origin:"https://blade.example",source:frame.contentWindow,data:{type:"blade:connector-auth-ready",nonce}}))
 expect(send).not.toHaveBeenCalled();cleanup()
})

it("does not depend on secure-context randomUUID for LAN HTTP hosts",()=>{
 const randomValues=crypto.getRandomValues.bind(crypto)
 vi.stubGlobal("crypto",{getRandomValues:randomValues})
 const client=new BladeClient({baseUrl:"http://192.168.120.226:8020",token:"test-only"})
 const frame=document.createElement("iframe");document.body.append(frame)
 const cleanup=client.connectors.bindBrowserAuthorizationFrame(frame,"connector.personal.crm")
 expect(new URL(frame.src).searchParams.get("handoff")).toMatch(/^[a-f0-9]{64}$/)
 cleanup()
})
