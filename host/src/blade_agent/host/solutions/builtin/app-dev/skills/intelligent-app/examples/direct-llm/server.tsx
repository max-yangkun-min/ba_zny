// 后端只做两件事：把 llm-chat 组件挂上去，托管前端构建产物。
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createLlmChat } from "./src/components/llm-chat.tsx"
import { handleOrdersRequest } from "./src/orders.tsx"

const PORT = Number(process.env.PORT || 3000)
const llm = createLlmChat({
  configFile: fileURLToPath(new URL("./.data/config.json", import.meta.url)),
  // 配上这一段，设置里就多一个「用 Blade 账号登录」——点一下自动配好模型服务，
  // 用户不用自己去找密钥。拿到的 PAT 正是 LLM Gateway 认的凭据。
  blade: process.env.BLADE_AGENT_URL
    ? {
        baseUrl: process.env.BLADE_AGENT_URL,
        // 不配也行：登录后会问 Blade 自己在用哪个网关。这里只是问不到时的兜底，
        // 别把端口写死在代码里——不同部署不一样（实测 30000 / 31000 都有）。
        gatewayUrl: process.env.LLM_GATEWAY_URL,
        model: process.env.LLM_MODEL,
      }
    : undefined,
  env: { baseUrl: process.env.LLM_BASE_URL, apiKey: process.env.LLM_API_KEY, model: process.env.LLM_MODEL },
})

createServer(async (req, res) => {
  if (await llm.handle(req, res)) return
  // 应用自己的业务接口——前端的 onToolCall 查的就是它
  const orders = handleOrdersRequest(req.url ?? "")
  if (orders) {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(orders))
    return
  }
  // 开发时前端跑 vite（见 README），这里只兜底 dist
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
