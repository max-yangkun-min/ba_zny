import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

describe("connector lifecycle", () => {
 it("keeps bearer identity and reserves only local source names", async () => {
  const fetchImpl=vi.fn(async (_input:RequestInfo|URL,init?:RequestInit)=>{
   expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-only")
   return Response.json({plugin:{active:true},sync_version:0})
  })
  const client=new BladeClient({baseUrl:"https://blade.example",token:"test-only",fetchImpl})
  await client.connectors.list()
  await client.connectors.connect("connector.personal.crm",{set:[],remove:[]})
  await client.connectors.disconnect("connector.personal.crm")
  await client.sessions.setSessionPluginActivation("chat","connector.personal.crm",true)
  await client.sessions.setSessionPluginActivation("chat","connector.crm",true)
  expect(String(fetchImpl.mock.calls[3][0])).toContain("/connectors/connector.personal.crm:activation")
  expect(String(fetchImpl.mock.calls[4][0])).toContain("/plugins/connector.crm:activation")
 })
})
