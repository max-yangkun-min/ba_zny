import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createLlmChat } from "./src/components/llm-chat.tsx"
import { handleOrdersRequest } from "./src/orders.tsx"

const PORT = Number(process.env.PORT || 3000)
const llm = createLlmChat({
  configFile: fileURLToPath(new URL("./.data/config.json", import.meta.url)),
  blade: process.env.BLADE_AGENT_URL
    ? {
        baseUrl: process.env.BLADE_AGENT_URL,
        gatewayUrl: process.env.LLM_GATEWAY_URL,
        model: process.env.LLM_MODEL,
      }
    : undefined,
  env: { baseUrl: process.env.LLM_BASE_URL, apiKey: process.env.LLM_API_KEY, model: process.env.LLM_MODEL },
})

createServer(async (req, res) => {
  if (await llm.handle(req, res)) return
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
