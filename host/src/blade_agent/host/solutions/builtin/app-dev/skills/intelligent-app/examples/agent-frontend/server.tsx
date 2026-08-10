// 模式二的浏览器直连 Blade，不需要后端中转对话；这个后端只提供**应用自己的业务接口**，
// 智能体通过 Skill 回头调它。
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { handleOrdersRequest } from "./src/orders.tsx"

const PORT = Number(process.env.PORT || 3100)

createServer(async (req, res) => {
  const orders = handleOrdersRequest(req.url ?? "")
  if (orders) {
    // 智能体在自己的沙盒里跨源调用，要允许
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" })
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
