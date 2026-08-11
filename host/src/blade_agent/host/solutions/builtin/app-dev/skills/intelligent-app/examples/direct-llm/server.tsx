// 后端只做两件事：把 llm-chat 组件挂上去，托管前端构建产物。
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createLlmChat } from "./src/components/llm-chat.tsx"
import { handleOrdersRequest, queryOrders } from "./src/orders.tsx"

const PORT = Number(process.env.PORT || 3000)
const llm = createLlmChat({
  systemPrompt: "你是订单业务助手，用简体中文回答，回答尽量简短直接。订单相关的问题必须调 query_orders 查真实数据，不要凭印象回答。",
  // 直接调模型这一路没有智能体，"回调自己的系统"靠 function calling：
  // 模型决定要查，这里在服务端执行，再把结果喂回去让它接着说。
  tools: [
    {
      name: "query_orders",
      description: "查询本系统的订单。可按状态、负责人、金额下限筛选，返回条数、合计金额和明细。",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", description: "已发货 / 待付款 / 退款中 / 已完成" },
          owner: { type: "string", description: "负责人姓名" },
          minAmount: { type: "number", description: "金额下限，含等于" },
        },
      },
      run: (args) => queryOrders(args as { status?: string; owner?: string; minAmount?: number }),
    },
  ],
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
  // 应用自己的业务接口——上面那个函数查的就是它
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
