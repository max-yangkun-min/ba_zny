// 模式一：直接调模型的对话。模型调用只发生在这里，浏览器永远拿不到密钥。
// 这一模式没有智能体、没有工具——上下文由应用自己拼，模型只负责回话。
import { createServer } from "node:http"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"

const PORT = Number(process.env.PORT || 3000)
const CONFIG_DIR = fileURLToPath(new URL("./.data/", import.meta.url))
const CONFIG_FILE = `${CONFIG_DIR}config.json`

// 应用自己的身份和规矩写在这里。换成你的业务提示词即可。
const SYSTEM_PROMPT = "你是订单业务助手，用简体中文回答，回答尽量简短直接。"
// 只把最近若干轮发给模型：对话越长越贵，也越容易超上下文。
const MAX_TURNS = 20

// 环境变量只是初始值；用户在设置页填的值优先，存在服务端，不进浏览器。
let config = {
  baseUrl: process.env.LLM_BASE_URL ?? "",
  apiKey: process.env.LLM_API_KEY ?? "",
  model: process.env.LLM_MODEL ?? "",
}

async function loadConfig() {
  try {
    config = { ...config, ...JSON.parse(await readFile(CONFIG_FILE, "utf-8")) }
  } catch {
    // 还没配过，用环境变量里的初始值
  }
}

async function saveConfig(next) {
  config = next
  await mkdir(CONFIG_DIR, { recursive: true })
  await writeFile(CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 })
}

const isConfigured = () => Boolean(config.baseUrl && config.apiKey && config.model)

// 回给浏览器的永远是掩码：用户能看出配没配、配的是哪一把，但拿不到原文。
function maskKey(key) {
  if (!key) return ""
  return key.length <= 8 ? "****" : `${key.slice(0, 4)}****${key.slice(-4)}`
}

async function callModel(messages, { stream = false } = {}) {
  const url = `${config.baseUrl.replace(/\/$/, "")}/chat/completions`
  let resp
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({ model: config.model, messages, stream }),
    })
  } catch (err) {
    // fetch 抛出来的原始信息是 "fetch failed"，看不出是哪台服务连不上。
    // 离线环境里地址配错是最常见的故障，这里必须把地址显示出来。
    throw new Error(`连不上模型服务 ${url}：${err.cause?.code ?? err.message}`)
  }
  if (!resp.ok) {
    const detail = (await resp.text()).slice(0, 200)
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`模型服务拒绝了密钥（${resp.status}），请到设置里检查密钥`)
    }
    throw new Error(`模型服务返回 ${resp.status}：${detail}`)
  }
  return resp
}

// 把 OpenAI 兼容的 SSE 流拆成一段段文本增量
async function* streamDeltas(resp) {
  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith("data:")) continue
      const payload = trimmed.slice(5).trim()
      if (payload === "[DONE]") return
      try {
        const delta = JSON.parse(payload).choices?.[0]?.delta?.content
        if (delta) yield delta
      } catch {
        // 心跳或半行，忽略
      }
    }
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(body))
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}")
}

const NOT_CONFIGURED = "还没有配置模型服务，请到设置里填写地址、密钥和模型名"

const server = createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    const html = await readFile(fileURLToPath(new URL("./index.html", import.meta.url)))
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end(html)
    return
  }

  // 设置页读当前配置：密钥只回掩码
  if (req.method === "GET" && req.url === "/api/settings") {
    sendJson(res, 200, {
      baseUrl: config.baseUrl,
      model: config.model,
      apiKeyMasked: maskKey(config.apiKey),
      configured: isConfigured(),
    })
    return
  }

  // 保存设置：密钥留空表示不改动，避免用户为了改模型名而重敲一遍密钥
  if (req.method === "PUT" && req.url === "/api/settings") {
    try {
      const body = await readBody(req)
      const next = {
        baseUrl: String(body.baseUrl ?? "").trim(),
        model: String(body.model ?? "").trim(),
        apiKey: body.apiKey ? String(body.apiKey).trim() : config.apiKey,
      }
      if (!next.baseUrl || !next.model || !next.apiKey) {
        return sendJson(res, 400, { error: "地址、密钥和模型名都要填" })
      }
      new URL(next.baseUrl) // 地址不合法就当场报错，别等到对话时才失败
      await saveConfig(next)
      sendJson(res, 200, { ok: true, apiKeyMasked: maskKey(next.apiKey), configured: true })
    } catch (err) {
      sendJson(res, 400, { error: `保存失败：${err.message}` })
    }
    return
  }

  // 测试连接：让用户当场知道配对没配对，而不是等到第一次说话才发现
  if (req.method === "POST" && req.url === "/api/settings/test") {
    if (!isConfigured()) return sendJson(res, 503, { error: NOT_CONFIGURED })
    try {
      await (await callModel([{ role: "user", content: "回复一个字：好" }])).json()
      sendJson(res, 200, { ok: true })
    } catch (err) {
      sendJson(res, 502, { error: err.message })
    }
    return
  }

  // 对话：整段历史由浏览器带上来，服务端补系统提示并裁剪长度
  if (req.method === "POST" && req.url === "/api/chat") {
    if (!isConfigured()) return sendJson(res, 503, { error: NOT_CONFIGURED })
    let history
    try {
      const body = await readBody(req)
      history = Array.isArray(body.messages) ? body.messages : []
      if (history.length === 0) return sendJson(res, 400, { error: "没有要发送的内容" })
    } catch (err) {
      return sendJson(res, 400, { error: `请求格式不对：${err.message}` })
    }

    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      ...history.slice(-MAX_TURNS).map((m) => ({ role: m.role, content: m.content })),
    ]

    // 一旦开始流式就已经回了 200，后面的失败只能通过事件告诉前端。
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    })
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    try {
      for await (const delta of streamDeltas(await callModel(messages, { stream: true }))) {
        send("delta", { text: delta })
      }
      send("done", {})
    } catch (err) {
      send("failed", { error: err.message })
    }
    res.end()
    return
  }

  sendJson(res, 404, { error: "not found" })
})

await loadConfig()
server.listen(PORT, "0.0.0.0", () => console.log(`http://0.0.0.0:${PORT}`))
