import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createAgentBridge } from "./src/components/agent-bridge.tsx"
import { handleOrdersRequest } from "./src/orders.tsx"
import { buildOrderSkill } from "./src/order-skill.tsx"

const PORT = Number(process.env.PORT || 3000)
const APP_URL = process.env.APP_PUBLIC_URL ?? `http://127.0.0.1:${Number(process.env.PORT || 3000)}`
const agent = createAgentBridge({
  intent: "业务助手",
  configFile: fileURLToPath(new URL("./.data/config.json", import.meta.url)),
  env: { baseUrl: process.env.BLADE_AGENT_URL, token: process.env.BLADE_AGENT_TOKEN },
  skills: [buildOrderSkill(APP_URL)],
})

createServer(async (req, res) => {
  if (await agent.handle(req, res)) return
  const orders = handleOrdersRequest(req.url ?? "")
  if (orders) {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(orders))
    return
  }
  try {
    const file = req.url === "/" || !req.url ? "index.html" : req.url.slice(1)
    const body = await readFile(fileURLToPath(new URL(`./dist/${file}`, import.meta.url)))
    res.writeHead(200, { "Content-Type": file.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8" })
    res.end(body)
  } catch {
    res.writeHead(404, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ error: "not found" }))
  }
}).listen(PORT, "0.0.0.0", () => console.log(`http://0.0.0.0:${PORT}`))
