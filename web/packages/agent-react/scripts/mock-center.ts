import { App } from "@modelcontextprotocol/ext-apps"

const app = new App({ name: "Mock Center", version: "1.0.0" })
const root = document.getElementById("app")!
root.innerHTML = `<header><h1>Mock Center</h1><span>演示数据中心</span></header>
<form id="browser"><label>数据集<select id="dataset" required><option value="">选择数据集</option></select></label>
<label id="table-label" hidden>数据表<select id="table"></select></label><button id="load" type="submit">查看数据</button></form>
<p id="error" role="alert"></p><section id="result" hidden><h2 id="name"></h2><p id="summary"></p>
<div class="table-scroll"><table id="sample"></table></div><p id="count"></p>
<label>分析问题<textarea id="question" rows="2"></textarea></label>
<button id="send" type="button">加入待发送区</button><span id="sent" role="status"></span></section>`
const error = document.getElementById("error")!
const datasetSelect = document.getElementById("dataset") as HTMLSelectElement
const tableSelect = document.getElementById("table") as HTMLSelectElement
const question = document.getElementById("question") as HTMLTextAreaElement
type Dataset = { id: string; name: string; summary: string; questions?: string[] }
type Snapshot = { datasets: Dataset[]; dataset?: Dataset; tables?: string[]; table?: string; sample?: { columns: string[]; rows: unknown[][]; row_count: number } }
let snapshot: Snapshot | undefined
let rendered = ""
function render(result: { structuredContent?: Record<string, unknown>; isError?: boolean; content?: unknown[] }) {
  if (result.isError) {
    error.textContent = "数据读取失败，请稍后重试"
    return
  }
  const data = result.structuredContent as Snapshot | undefined
  if (!data || !Array.isArray(data.datasets)) return
  error.textContent = ""
  const revision = JSON.stringify(data)
  if (revision === rendered) return
  rendered = revision
  snapshot = data
  datasetSelect.replaceChildren(new Option("选择数据集", ""), ...data.datasets.map((item) => new Option(item.name, item.id)))
  datasetSelect.value = data.dataset?.id ?? ""
  tableSelect.replaceChildren(...(data.tables ?? []).map((name) => new Option(name, name)))
  tableSelect.value = data.table ?? ""
  document.getElementById("table-label")!.hidden = !data.tables?.length
  document.getElementById("result")!.hidden = !data.dataset
  if (data.dataset && data.sample) {
    document.getElementById("name")!.textContent = data.dataset.name
    document.getElementById("summary")!.textContent = data.dataset.summary
    const table = document.getElementById("sample")!
    table.replaceChildren()
    const header = document.createElement("tr")
    for (const column of data.sample.columns) {
      const cell = document.createElement("th")
      cell.textContent = column
      header.append(cell)
    }
    table.append(header)
    for (const values of data.sample.rows) {
      const row = document.createElement("tr")
      for (const value of values) {
        const cell = document.createElement("td")
        cell.textContent = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "")
        row.append(cell)
      }
      table.append(row)
    }
    document.getElementById("count")!.textContent = `${data.sample.row_count} 条样例`
    question.value = data.dataset.questions?.[0] ?? ""
  }
  void app.sendSizeChanged({ height: document.documentElement.scrollHeight })
  void syncModelContext()
}
// 当前选择本身就是 App 的模型上下文：保存为会话状态，下一个新运行才读它。
async function syncModelContext() {
  if (!snapshot?.dataset) return
  const table = snapshot.table ? `；数据表：${snapshot.table}` : ""
  const rows = snapshot.sample ? `；样例行数：${snapshot.sample.row_count}` : ""
  const text = `当前选择的数据集：${snapshot.dataset.name}（${snapshot.dataset.id}）${table}${rows}`
  try {
    await app.updateModelContext({ content: [{ type: "text", text }] })
  } catch {
    // 保存失败不影响卡片本身可用；用户仍可继续查看数据或加入待发送区。
  }
}
app.ontoolresult = render
datasetSelect.onchange = () => {
  tableSelect.replaceChildren()
  document.getElementById("table-label")!.hidden = true
}
document.getElementById("browser")!.addEventListener("submit", async (event) => {
  event.preventDefault()
  const load = document.getElementById("load") as HTMLButtonElement
  load.disabled = true
  datasetSelect.disabled = true
  tableSelect.disabled = true
  error.textContent = ""
  document.getElementById("sent")!.textContent = ""
  try {
    render(await app.callServerTool({ name: "inspect_dataset", arguments: { dataset_id: datasetSelect.value, table: tableSelect.value } }))
  } catch { error.textContent = "无法连接演示数据中心，请稍后重试" }
  finally { load.disabled = false; datasetSelect.disabled = false; tableSelect.disabled = false }
})
document.getElementById("send")!.onclick = async () => {
  if (!snapshot?.dataset || !snapshot.sample) return
  const button = document.getElementById("send") as HTMLButtonElement
  button.disabled = true
  try {
    const text = `${question.value}\n\n数据来源：Mock Center / ${snapshot.dataset.name}\n数据集：${snapshot.dataset.id}\n数据表：${snapshot.table}\n样例（非完整数据）：\n${JSON.stringify(snapshot.sample)}`
    await app.sendMessage({ role: "user", content: [{ type: "text", text }] })
    document.getElementById("sent")!.textContent = "已加入待发送区"
    error.textContent = ""
  } catch { error.textContent = "无法加入待发送区" }
  finally { button.disabled = false }
}
void app.connect().catch(() => { error.textContent = "应用连接失败" })
