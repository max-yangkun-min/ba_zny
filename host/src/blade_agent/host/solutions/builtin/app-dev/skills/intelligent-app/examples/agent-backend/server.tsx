// 后端只做两件事：把 agent-bridge 组件挂上去，托管前端构建产物。
// 令牌只在这一侧，浏览器拿不到，也不直接连 Blade。
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createAgentBridge } from "./src/components/agent-bridge.tsx"
import { handleOrdersRequest } from "./src/orders.tsx"
import { buildOrderSkill } from "./src/order-skill.tsx"

const PORT = Number(process.env.PORT || 3000)
// 智能体在自己的沙盒里，要能回头调到这个应用，所以地址得是它访问得到的
const APP_URL = process.env.APP_PUBLIC_URL ?? `http://127.0.0.1:${Number(process.env.PORT || 3000)}`
const agent = createAgentBridge({
  intent: "业务助手",
  configFile: fileURLToPath(new URL("./.data/config.json", import.meta.url)),
  env: { baseUrl: process.env.BLADE_AGENT_URL, token: process.env.BLADE_AGENT_TOKEN },
  // 建会话时把 Skill 一起交上去：智能体据此回调本应用的订单接口
  skills: [buildOrderSkill(APP_URL)],
  // 业务逻辑插在这里：鉴权、审计、限流、把当前用户能看的数据拼进去
  // beforeSend: async (message) => `${message}\n\n[当前用户：${currentUser}]`,
})

createServer(async (req, res) => {
  if (await agent.handle(req, res)) return
  // 应用自己的业务接口——Skill 里让智能体 curl 的就是它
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
