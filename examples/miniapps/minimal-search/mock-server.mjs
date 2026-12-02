// SEARCH_TOKEN must match the administrator's search_token. No dependencies.
import { createServer } from "node:http"
const token = process.env.SEARCH_TOKEN
if (!token) throw new Error("请先设置 SEARCH_TOKEN")
createServer((req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8")
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end(JSON.stringify({ detail: "搜索密钥不正确" })); return
  }
  const url = new URL(req.url, "http://search.local")
  if (url.pathname !== "/api/search") { res.writeHead(404).end('{}'); return }
  const q = url.searchParams.get("q") || "资料"
  res.end(JSON.stringify({ items: Array.from({ length: 15 }, (_, i) => ({ title: `${q} · 单位资料 ${i + 1}`, summary: `关于${q}的示例摘要 ${i + 1}`, url: `https://docs.intra/material/${i + 1}` })) }))
}).listen(Number(process.env.PORT || 18991), "0.0.0.0", () => console.log("模拟搜索服务已启动"))
