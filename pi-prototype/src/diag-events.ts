import { config } from "dotenv"
config()

import { AgentManager } from "./agent-manager.js"
import { getModel } from "./pi-shim.js"
import { SkillClient } from "./skill-client.js"
import { McpClientPool } from "./mcp-client.js"
import { isRecord } from "./utils.js"

const model = getModel("openrouter", "anthropic/claude-haiku-4.5")
const workDir = "/tmp/helicone-test-" + Date.now()

const mgr = new AgentManager({
  workspace: workDir,
  model,
  skillClient: new SkillClient(),
  mcpClientPool: new McpClientPool(),
})

console.log("sessionId:", mgr.sessionId)
console.log("heliconeEnabled:", mgr.heliconeEnabled)
console.log("manager model baseUrl:", isRecord(mgr.model) ? (mgr.model as any).baseUrl : "N/A")
console.log("manager model headers:", isRecord(mgr.model) ? (mgr.model as any).headers : "N/A")

const agent = await mgr.createRootAgent({
  task: "1+1=? 只回答数字",
})

console.log("Root agent status:", agent.status)

const start = Date.now()
while (Date.now() - start < 30_000) {
  const agents = mgr.listAgents()
  if (agents.every(a => ["completed", "failed", "aborted"].includes(a.status))) {
    console.log("Done:", agents.map(a => `${a.id}:${a.status}`))
    break
  }
  await new Promise(r => setTimeout(r, 1000))
}

await mgr.dispose()
console.log("Session:", mgr.sessionId)
process.exit(0)
