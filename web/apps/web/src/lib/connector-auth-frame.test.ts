// @vitest-environment jsdom
import { BladeClient } from "@blade-hq/agent-client"
import { afterEach, expect, it, vi } from "vitest"
import { connectorFrameClientOptions, isValidConnectorParentOrigin, getConnectorAuthBasePath, receiveConnectorFrameIdentity } from "./connector-auth-frame"
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals()})
it("handed-off identity stays in memory without touching origin credentials",()=>{
 const set=vi.spyOn(Storage.prototype,"setItem")
 const remove=vi.spyOn(Storage.prototype,"removeItem")
 const client=new BladeClient(connectorFrameClientOptions())
 client.setToken("test-only-handoff")
 expect(client.token).toBe("test-only-handoff")
 expect(set).not.toHaveBeenCalled()
 expect(remove).not.toHaveBeenCalled()
})
it.each(["https://app.example","http://localhost:3000","chrome-extension://extension-id","moz-extension://extension-id"])("accepts the supported parent origin %s",(origin)=>expect(isValidConnectorParentOrigin(origin)).toBe(true))
it.each(["*","null","https://user:pass@app.example","https://app.example/path","https://app.example#fragment","javascript:alert(1)"])("rejects non-origin %s",(origin)=>expect(isValidConnectorParentOrigin(origin)).toBe(false))

it("derives route and backend from the same deployment prefix",()=>{
 window.history.replaceState(null,"","/blade/connector-auth/connector.personal.crm?handoff=nonce")
 expect(getConnectorAuthBasePath(window.location.pathname)).toBe("/blade")
 expect(connectorFrameClientOptions().baseUrl).toBe(`${window.location.origin}/blade`)
 window.history.replaceState(null,"","/")
 expect(getConnectorAuthBasePath("/chat/one")).toBeNull()
 expect(getConnectorAuthBasePath("/connector-auth/connector.personal.crm")).toBe("")
})

it("cross-origin null identity cannot fall back to existing Blade cookies", async () => {
 window.history.replaceState(null,"","/connector-auth/demo?handoff=nonce&parent_origin=https%3A%2F%2Fparent.example")
 let accepted=false
 const identity=receiveConnectorFrameIdentity().then(token=>{accepted=true;return token})
 const send=(token: string|null)=>window.dispatchEvent(new MessageEvent("message",{origin:"https://parent.example",source:window.parent,data:{type:"blade:connector-auth-identity",nonce:"nonce",token}}))
 send(null)
 await Promise.resolve()
 expect(accepted).toBe(false)
 send("test-only-identity")
 expect(await identity).toBe("test-only-identity")
 window.history.replaceState(null,"","/")
})

it.each(["/connector-auth/demo?embedded=1","/connector-auth/demo/?embedded=1&handoff="])("framed route %s requires identity before any cookie bootstrap",async(path)=>{
 vi.stubGlobal("parent",{})
 window.history.replaceState(null,"",path)
 vi.resetModules()
 const frame=await import("./connector-auth-frame")
 expect(frame.isConnectorAuthFrame).toBe(true)
 await expect(frame.receiveConnectorFrameIdentity()).rejects.toThrow("登录入口无效")
 window.history.replaceState(null,"","/")
})

it("top-level authorization keeps the same route prefix without requiring a handoff",async()=>{
 window.history.replaceState(null,"","/blade/connector-auth/demo")
 vi.resetModules()
 const route=await import("./connector-auth-frame")
 expect(route.isConnectorAuthFrame).toBe(false)
 expect(route.getConnectorAuthBasePath(window.location.pathname)).toBe("/blade")
 expect(route.connectorFrameClientOptions().baseUrl).toBe(`${window.location.origin}/blade`)
 window.history.replaceState(null,"","/")
})

it.each([
 ["/CONNECTOR-AUTH/demo", ""],
 ["/%63onnector-auth/demo", ""],
 ["/blade/%63onnector-auth/demo/", "/blade"],
 ["/%2562lade/connector-auth/demo", "/%2562lade"],
])("router-equivalent auth path %s cannot bypass the handoff",async(path,base)=>{
 vi.stubGlobal("parent",{})
 window.history.replaceState(null,"",path)
 vi.resetModules()
 const frame=await import("./connector-auth-frame")
 expect(frame.isConnectorAuthFrame).toBe(true)
 expect(frame.getConnectorAuthBasePath(window.location.pathname)).toBe(base)
 await expect(frame.receiveConnectorFrameIdentity()).rejects.toThrow("登录入口无效")
 window.history.replaceState(null,"","/")
})
