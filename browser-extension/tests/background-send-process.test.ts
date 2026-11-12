import { expect, it } from "vitest"
import { createExtensionBaClient, TokenProvider } from "../ba-client.js"

it.runIf(Boolean(process.env.BLADE_BROWSER_PUBLIC_URL))("background browser actions use the shared durable send", async () => {
  const scenario = process.env.BLADE_BROWSER_SEND_SCENARIO!
  const client = createExtensionBaClient({serverUrl:process.env.BLADE_BROWSER_PUBLIC_URL!,tokenProvider:new TokenProvider({getToken:async()=>"fixture"})})
  const native = scenario === "native"
  const message = scenario === "empty" || native ? "" : "original browser input"
  const pending = client.chat.send(process.env.BLADE_BROWSER_PUBLIC_SESSION!,message,{
    requestId:"browser-request", browserSafetyContext:"original browser page and safety data",
    ...(scenario === "resume" ? {resumeBrowser:true} : {}),
    ...(native ? {askuserAnswer:{tool_call_id:"browser-question",selections:{0:[0]},custom:{}}} : {}),
  })
  if(scenario === "empty") await expect(pending).rejects.toThrow()
  else expect(await pending).toMatchObject({status:"accepted",requestId:"browser-request"})
},15000)
