import type { BladeClient } from "@blade-hq/agent-client/internal"
import { act, renderHook, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { useSessionPluginActivation } from "../src/components/use-session-plugin-activation"

it("skips local connector config enrichment and preserves ordinary connector.crm",async()=>{
 const getSessionPluginConfig=vi.fn().mockResolvedValue({config:{state:"not_required"}})
 const item={installed:true,active:true,projected:false,status:"valid",config:"unchecked"}
 const client={sessions:{listSessionPlugins:vi.fn().mockResolvedValue({plugins:[{...item,name:"connector.personal.crm"},{...item,name:"connector.crm"}]}),getSessionPluginConfig},plugins:{getCatalogSnapshot:()=>undefined,getCatalogScope:()=>0,subscribeCatalog:()=>()=>{},catalog:vi.fn().mockResolvedValue({plugins:[]})}} as unknown as BladeClient
 const {result}=renderHook(()=>useSessionPluginActivation({client,sessionId:"chat"}))
 act(()=>result.current.reload())
 await waitFor(()=>expect(result.current.items).toHaveLength(2))
 expect(getSessionPluginConfig).toHaveBeenCalledTimes(1)
 expect(getSessionPluginConfig).toHaveBeenCalledWith("chat","connector.crm",expect.anything())
})
