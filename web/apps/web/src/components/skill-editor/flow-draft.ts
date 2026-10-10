import yaml from "js-yaml"
import { type FlowStepView, type FlowViewModel, stepLabel } from "./flow-model"

/**
 * 人工编辑模式的草稿：不可变树操作、引用可达性、未填完整标记、写回 YAML 与 SKILL.md 的
 * 「执行流程」一节。纯函数，画布与表单只管渲染和事件。规则对齐 host/resources/flow.py。
 */

/** 步骤所在列表：并行分支序号，或 choice 的是 / 否分支。 */
export type BranchKey = "yes" | "no" | number
export interface Slot {
  parentId: string | null
  key: BranchKey
}
export const TOP: Slot = { parentId: null, key: 0 }

export function walk(steps: FlowStepView[], fn: (step: FlowStepView) => void) {
  for (const step of steps) {
    fn(step)
    for (const branch of step.branches ?? []) walk(branch, fn)
    if (step.whenYes) walk(step.whenYes, fn)
    if (step.whenNo) walk(step.whenNo, fn)
  }
}

/** 新步骤 id：s1, s2…，跳过已有 id 与输入名（同一命名空间）。 */
export function nextId(steps: FlowStepView[], taken: Iterable<string> = []): string {
  const used = new Set(taken)
  walk(steps, (step) => used.add(step.id))
  for (let i = 1; ; i++) if (!used.has(`s${i}`)) return `s${i}`
}

export function newStep(type: string, id: string): FlowStepView {
  switch (type) {
    case "parallel":
      return { id, type, description: "", branches: [[], []] }
    case "choice":
      return { id, type, description: "", command: "", whenYes: [], whenNo: [] }
    case "command":
      return { id, type, description: "", command: "" }
    case "end":
      return { id, type, description: "" }
    default:
      return { id, type: "agent", description: "", prompt: "" }
  }
}

export function findById(steps: FlowStepView[], id: string | null | undefined): FlowStepView | null {
  let hit: FlowStepView | null = null
  if (id) walk(steps, (step) => { if (step.id === id) hit = step })
  return hit
}

export function mapById(steps: FlowStepView[], id: string, fn: (step: FlowStepView) => FlowStepView): FlowStepView[] {
  return steps.map((step) => {
    if (step.id === id) return fn(step)
    const next = { ...step }
    if (step.branches) next.branches = step.branches.map((branch) => mapById(branch, id, fn))
    if (step.whenYes) next.whenYes = mapById(step.whenYes, id, fn)
    if (step.whenNo) next.whenNo = mapById(step.whenNo, id, fn)
    return next
  })
}

export function removeById(steps: FlowStepView[], id: string): FlowStepView[] {
  return steps
    .filter((step) => step.id !== id)
    .map((step) => {
      const next = { ...step }
      if (step.branches) next.branches = step.branches.map((branch) => removeById(branch, id))
      if (step.whenYes) next.whenYes = removeById(step.whenYes, id)
      if (step.whenNo) next.whenNo = removeById(step.whenNo, id)
      return next
    })
}

function listAt(steps: FlowStepView[], slot: Slot): FlowStepView[] {
  if (slot.parentId === null) return steps
  const parent = findById(steps, slot.parentId)
  if (!parent) return []
  if (slot.key === "yes") return parent.whenYes ?? []
  if (slot.key === "no") return parent.whenNo ?? []
  return parent.branches?.[slot.key] ?? []
}

function withList(parent: FlowStepView, key: BranchKey, list: FlowStepView[]): FlowStepView {
  if (key === "yes") return { ...parent, whenYes: list }
  // 放进「否」分支就不再是「不成立即结束」
  if (key === "no") return { ...parent, whenNo: list, elseStop: false }
  return { ...parent, branches: (parent.branches ?? []).map((branch, i) => (i === key ? list : branch)) }
}

/** 这个类型的步骤能不能放进这个列表的这个位置；不能时给原因。 */
export function placementError(steps: FlowStepView[], slot: Slot, index: number, type: string): string | null {
  if (slot.parentId !== null && (type === "parallel" || type === "choice")) return "分支里不能再放并行组或条件"
  if (type === "end" && slot.parentId !== null && typeof slot.key === "number") return "结束节点不能放在并行分支里"
  const list = listAt(steps, slot)
  const endIndex = list.findIndex((step) => step.type === "end")
  if (endIndex !== -1 && index > endIndex) return "结束节点后面不能再放步骤"
  if (type === "end" && index < list.length) return "结束节点只能放在最后"
  return null
}

export function insertAt(steps: FlowStepView[], slot: Slot, index: number, step: FlowStepView): FlowStepView[] {
  if (placementError(steps, slot, index, step.type)) return steps
  if (slot.parentId === null) return [...steps.slice(0, index), step, ...steps.slice(index)]
  return mapById(steps, slot.parentId, (parent) => {
    const list = listAt([parent], { parentId: parent.id, key: slot.key })
    return withList(parent, slot.key, [...list.slice(0, index), step, ...list.slice(index)])
  })
}

/** 把已有步骤挪到目标位置（index 按挪动前的列表算）。不能放就原样返回。 */
export function moveTo(steps: FlowStepView[], id: string, slot: Slot, index: number): FlowStepView[] {
  const step = findById(steps, id)
  if (!step || slot.parentId === id) return steps
  // 不能挪进自己的分支
  if (slot.parentId !== null && findById([step], slot.parentId)) return steps
  const source = listAt(steps, slot)
  const from = source.findIndex((item) => item.id === id)
  const target = from !== -1 && from < index ? index - 1 : index
  const without = removeById(steps, id)
  if (placementError(without, slot, target, step.type)) return steps
  return insertAt(without, slot, target, step)
}

/** 把 step 包进新并行组（放在原位置），step 是第一条分支，第二条分支放 sibling。 */
export function wrapInParallel(steps: FlowStepView[], id: string, groupId: string, sibling: FlowStepView): FlowStepView[] {
  const index = steps.findIndex((step) => step.id === id)
  const step = steps[index]
  if (!step || step.type === "parallel" || step.type === "choice" || step.type === "end") return steps
  const group: FlowStepView = { id: groupId, type: "parallel", description: "", branches: [[step], [sibling]] }
  return [...steps.slice(0, index), group, ...steps.slice(index + 1)]
}

/** 节点库「点一下」放哪：选中了并行组 / 条件就放进它的分支，选中了普通步骤就放在它后面，没选就加到末尾。 */
export function clickTarget(steps: FlowStepView[], selectedId: string | null): { slot: Slot; index: number } {
  const selected = findById(steps, selectedId)
  if (selected?.type === "parallel") {
    const branches = selected.branches ?? []
    const key = Math.max(0, branches.findIndex((branch) => branch.length === 0))
    const target = branches.some((branch) => branch.length === 0) ? key : Math.max(0, branches.length - 1)
    return { slot: { parentId: selected.id, key: target }, index: branches[target]?.length ?? 0 }
  }
  if (selected?.type === "choice") {
    const key: BranchKey = !selected.whenYes?.length || selected.elseStop ? "yes" : "no"
    return { slot: { parentId: selected.id, key }, index: (key === "yes" ? selected.whenYes : selected.whenNo)?.length ?? 0 }
  }
  const at = selected ? locateStep(steps, selected.id) : null
  if (at) return { slot: at.slot, index: at.index + 1 }
  return { slot: TOP, index: steps.at(-1)?.type === "end" ? steps.length - 1 : steps.length }
}

// ------------------------------------------------------------------ 引用

export interface RefOption {
  id: string
  label: string
}

const toRef = (step: FlowStepView): RefOption => ({ id: step.id, label: stepLabel(step) })

/** 运行到 id 这一步之前一定已有值的引用：输入、已完成的前序步骤；并行组跑完后组内全部；choice 只有它自己。 */
export function refsBefore(steps: FlowStepView[], id: string, inputs: string[] = []): RefOption[] {
  const available: RefOption[] = inputs.map((name) => ({ id: name, label: `输入 ${name}` }))
  for (const step of steps) {
    if (step.id === id) return available
    for (const branch of [...(step.branches ?? []), step.whenYes ?? [], step.whenNo ?? []]) {
      const prefix: RefOption[] = []
      for (const inner of branch) {
        if (inner.id === id) return [...available, ...prefix]
        if (inner.type !== "end") prefix.push(toRef(inner))
      }
    }
    if (step.type === "parallel") for (const branch of step.branches ?? []) for (const inner of branch) available.push(toRef(inner))
    if (step.type !== "end") available.push(toRef(step))
  }
  return available
}

// 与后端同一写法：{{ 与 }} 之间原样就是 id，带空格也算非法
const REF_RE = /\{\{([^{}]*)\}\}/g
const STEP_ID_RE = /^[a-z][a-z0-9_]{0,31}$/
export const MAX_FLOW_STEPS = 64

function refProblems(text: string | undefined, known: Set<string>, where: string): string[] {
  const problems: string[] = []
  for (const match of (text ?? "").matchAll(REF_RE)) {
    const id = match[1]
    if (!STEP_ID_RE.test(id)) problems.push(`引用 {{${id}}} 不是合法的步骤 id（花括号里不能有空格）`)
    else if (!known.has(id)) problems.push(`引用 {{${id}}} 在${where}还没有值`)
  }
  return problems
}

/** 会写进文件的字段：只检查这些（别的字段不写、表单也不显示，不该挡住「完成」）。 */
function writtenTexts(step: FlowStepView): (string | undefined)[] {
  switch (step.type) {
    case "agent":
      return [step.prompt]
    case "command":
      return [step.command]
    case "choice":
      return [step.command?.trim() ? step.command : step.prompt, step.elseStop ? step.elseOutput : undefined]
    case "end":
      return [step.output]
    default:
      return []
  }
}

/** 这一步还缺什么 / 引用了什么不存在的东西。空数组 = 填完整了。 */
export function stepProblems(steps: FlowStepView[], step: FlowStepView, inputs: string[] = []): string[] {
  const problems: string[] = []
  const blank = (value?: string) => !value?.trim()
  if (step.type === "agent" && blank(step.prompt)) problems.push("提示词还没填")
  if (step.type === "command" && blank(step.command)) problems.push("命令还没填")
  if (step.type === "choice") {
    if (blank(step.command) === blank(step.prompt)) problems.push("条件要在命令和提问里二选一")
    if (!step.whenYes?.length) problems.push("「是」分支至少要一步")
  }
  if (step.type === "parallel") {
    const branches = step.branches ?? []
    if (branches.length < 2) problems.push("并行组至少两条分支")
    if (branches.some((branch) => branch.length === 0)) problems.push("每条分支至少要一步")
  }
  const known = new Set(refsBefore(steps, step.id, inputs).map((ref) => ref.id))
  for (const text of writtenTexts(step)) problems.push(...refProblems(text, known, "这一步之前"))
  return problems
}

/** 不属于某一步的问题：空流程、步骤超限、result 模板引用。 */
export function flowLevelProblems(flow: FlowViewModel): string[] {
  const problems: string[] = []
  let total = 0
  walk(flow.steps, () => { total++ })
  if (total === 0) problems.push("流程至少要一步")
  if (total > MAX_FLOW_STEPS) problems.push(`步骤总数 ${total} 超过上限 ${MAX_FLOW_STEPS}`)
  const result = flow.extra?.result
  if (typeof result === "string") {
    const known = new Set(refsBefore(flow.steps, "\u0000", flow.inputs ?? []).map((ref) => ref.id))
    problems.push(...refProblems(result, known, "流程结果（result）里"))
  }
  return problems
}

export function flowProblemCount(steps: FlowStepView[], inputs: string[] = []): number {
  let count = 0
  walk(steps, (step) => { count += stepProblems(steps, step, inputs).length > 0 ? 1 : 0 })
  return count
}

/** 步骤在哪个列表的第几个（键盘操作用：在它后面加、上下移）。 */
export function locateStep(steps: FlowStepView[], id: string): { slot: Slot; index: number; size: number } | null {
  const search = (list: FlowStepView[], slot: Slot): { slot: Slot; index: number; size: number } | null => {
    const index = list.findIndex((step) => step.id === id)
    if (index !== -1) return { slot, index, size: list.length }
    for (const step of list) {
      const lists: [BranchKey, FlowStepView[] | undefined][] = [
        ...(step.branches ?? []).map((branch, i): [BranchKey, FlowStepView[]] => [i, branch]),
        ["yes", step.whenYes],
        ["no", step.whenNo],
      ]
      for (const [key, sub] of lists) {
        const hit = sub ? search(sub, { parentId: step.id, key }) : null
        if (hit) return hit
      }
    }
    return null
  }
  return search(steps, TOP)
}

/** 草稿相对原文件改了几处：增、删、字段变了、挪到别的列表各算一处；同一列表里的先后顺序变了算一处。 */
export function countChanges(before: FlowStepView[], after: FlowStepView[]): number {
  const shape = (steps: FlowStepView[]) => {
    const own = new Map<string, string>()
    const order = new Map<string, string[]>()
    const visit = (list: FlowStepView[], where: string) => {
      order.set(where, list.map((step) => step.id))
      for (const step of list) {
        const { branches, whenYes, whenNo, ...fields } = step
        // 分支条数算在并行组自己身上：加一条空分支也是改动
        own.set(step.id, JSON.stringify([where, fields, branches?.length ?? null]))
        branches?.forEach((branch, i) => visit(branch, `${step.id}/${i}`))
        if (whenYes) visit(whenYes, `${step.id}/yes`)
        if (whenNo) visit(whenNo, `${step.id}/no`)
      }
    }
    visit(steps, "")
    return { own, order }
  }
  const a = shape(before)
  const b = shape(after)
  let count = 0
  for (const [id, value] of a.own) if (b.own.get(id) !== value) count++
  for (const id of b.own.keys()) if (!a.own.has(id)) count++
  // 只比两边都还在这个列表里的步骤的相对顺序：挪走 / 挪来的已经在上面算过
  for (const [where, ids] of a.order) {
    const now = b.order.get(where) ?? []
    const stayed = (list: string[], other: string[]) => list.filter((id) => other.includes(id)).join(",")
    if (stayed(ids, now) !== stayed(now, ids)) count++
  }
  return count
}

// ------------------------------------------------------------------ 写回

function stepToYaml(step: FlowStepView): Record<string, unknown> {
  // 显式写出全部 id：前面插了步骤，后面的自动编号不会漂，{{id}} 引用不断
  const out: [string, unknown][] = [["id", step.id], ["type", step.type]]
  if (step.description.trim()) out.push(["description", step.description.trim()])
  const list = (steps: FlowStepView[]) => steps.map(stepToYaml)
  switch (step.type) {
    case "agent":
      out.push(["prompt", step.prompt ?? ""])
      if (step.skill?.trim()) out.push(["skill", step.skill.trim()])
      break
    case "command":
      out.push(["command", step.command ?? ""])
      break
    case "parallel":
      out.push(["branches", (step.branches ?? []).map(list)])
      break
    case "choice":
      out.push(step.command?.trim() ? ["command", step.command] : ["prompt", step.prompt ?? ""])
      out.push(["then", list(step.whenYes ?? [])])
      if (step.elseStop) {
        out.push(["else_stop", true])
        if (step.elseOutput?.trim()) out.push(["else_output", step.elseOutput])
      } else if (step.whenNo?.length) {
        out.push(["else", list(step.whenNo)])
      }
      break
    case "end":
      if (step.output?.trim()) out.push(["output", step.output])
      break
  }
  return Object.fromEntries(out)
}

/** 草稿 → flows/<name>.yaml。顶层除 steps 外的字段（inputs、result…）原样保留。 */
export function toFlowYaml(flow: FlowViewModel): string {
  const doc = { ...(flow.extra ?? {}), steps: flow.steps.map(stepToYaml) }
  return yaml.dump(doc, { lineWidth: -1, noRefs: true })
}

const MERMAID_FULL_WIDTH: Record<string, string> = {
  '"': "”", "[": "【", "]": "】", "(": "（", ")": "）", "{": "｛", "}": "｝", "|": "｜", "<": "‹", ">": "›",
  // 开头是 / \ 会被当成梯形节点语法，带 @ 的词会被当成边 id
  "/": "／", "\\": "＼", "@": "＠",
}

/** 节点文本：不加引号（SKILL.md 校验拒英文双引号），会打断 Mermaid 语法的符号换全角。 */
function mermaidText(text: string): string {
  return text.replace(/["[\](){}|<>/\\@]/g, (ch) => MERMAID_FULL_WIDTH[ch]).replace(/\s+/g, " ").trim()
}

/** 按步骤画「执行流程」里的 Mermaid 图（与 develop-skill 模板同一画法）。 */
export function flowMermaid(steps: FlowStepView[]): string {
  const lines = ["flowchart TD"]
  // 节点 id 加前缀：步骤可以叫 end，而 end 是 Mermaid 关键字
  const node = (step: FlowStepView) => `n_${step.id}`
  type Tail = { from: string; label?: string }
  const link = (tails: Tail[], to: string) => {
    for (const tail of tails) lines.push(`  ${tail.from} -->${tail.label ? `|${tail.label}|` : ""} ${to}`)
  }
  const draw = (list: FlowStepView[], tails: Tail[]): Tail[] => {
    let current = tails
    for (const step of list) {
      const label = step.type === "end" && !step.description.trim() ? "结束" : mermaidText(stepLabel(step)) || step.id
      if (step.type === "parallel") {
        current = (step.branches ?? []).flatMap((branch) => draw(branch, current))
        continue
      }
      const shape =
        step.type === "choice" ? `${node(step)}{${label}}` : step.type === "end" ? `${node(step)}([${label}])` : `${node(step)}[${label}]`
      lines.push(`  ${shape}`)
      link(current, node(step))
      if (step.type === "end") return []
      if (step.type !== "choice") {
        current = [{ from: node(step) }]
        continue
      }
      const yes = draw(step.whenYes ?? [], [{ from: node(step), label: "是" }])
      let no: Tail[] = [{ from: node(step), label: "否" }]
      if (step.elseStop) {
        // 前缀与步骤节点（n_）不同：步骤可以就叫 x_stop
        lines.push(`  stop_${step.id}([结束])`)
        link(no, `stop_${step.id}`)
        no = []
      } else if (step.whenNo?.length) {
        no = draw(step.whenNo, no)
      }
      current = [...yes, ...no]
    }
    return current
  }
  const tails = draw(steps, [])
  if (tails.length > 0) {
    lines.push("  done([完成])")
    link(tails, "done")
  }
  return lines.join("\n")
}

const FLOW_SECTION = "## 执行流程"
const FLOW_HEADING = /^## 执行流程\s*$/
const MERMAID_FLOWCHART = /^flowchart\s+(?:TB|TD|BT|LR|RL)\b/
const FLOW_SENTENCE =
  "本技能按固定流程执行：调用工具 `workflow:run`，skill_id 用本技能的 id，flow 用 main；不要自己拆解或复述步骤，用户提到的要求放进 inputs。"

/** 每行在代码块里的位置：开头 / 里面 / 收尾 / 不在（``` 与 ~~~ 都算，收尾标记要同字符且不短于开头）。 */
function fencedLines(lines: string[]): ("open" | "in" | "close" | null)[] {
  let fence: string | null = null
  return lines.map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length)) {
        fence = null
        return "close"
      }
      return "in"
    }
    if (marker) {
      fence = marker
      return "open"
    }
    return null
  })
}

/**
 * 纯流程技能的 SKILL.md：只换「执行流程」一节里的 Mermaid 图，这一节的其余文字和别的章节原样保留；
 * 这一节没有图就补在节末，没有这一节就整节补在末尾。换行风格（LF / CRLF）跟原文件。
 */
export function withFlowSection(skillMd: string, steps: FlowStepView[]): string {
  const eol = skillMd.includes("\r\n") ? "\r\n" : "\n"
  const lines = skillMd.split(/\r?\n/)
  // frontmatter 里的多行字符串可能含「## 执行流程」或没配对的 ``` ：只看正文，代码块状态也从正文开始算
  const bodyStart = lines[0]?.trim() === "---" ? lines.findIndex((line, i) => i > 0 && line.trim() === "---") + 1 : 0
  const fenced = [...lines.slice(0, bodyStart).map(() => null), ...fencedLines(lines.slice(bodyStart))]
  const chart = ["```mermaid", ...flowMermaid(steps).split("\n"), "```"]
  // 标题认法与后端 extract_markdown_section 相同：顶格「## 执行流程」，到下一个顶格「## 」为止
  const start = lines.findIndex((line, i) => i >= bodyStart && !fenced[i] && FLOW_HEADING.test(line))
  // 只认顶层代码块的开头：四个反引号 / ~~~ 包着的示例里的 ```mermaid 不是真图
  if (start === -1) {
    const body = lines.join(eol).trimEnd()
    return [body, [FLOW_SECTION, "", FLOW_SENTENCE, "", ...chart].join(eol)].filter(Boolean).join(eol + eol) + eol
  }
  let end = start + 1
  while (end < lines.length && (fenced[end] || !/^## /.test(lines[end]))) end++
  // 只换 flowchart 那块（与后端校验同一认法：首个非空行是「flowchart 方向」）；同节里别的图
  // （如 sequenceDiagram）原样保留，都不是 flowchart 就补在节末
  for (let open = start + 1; open < end; open++) {
    if (fenced[open] !== "open" || !/^\s*(`{3,}|~{3,})\s*mermaid\b/.test(lines[open])) continue
    const opener = /^\s*(`{3,}|~{3,})/.exec(lines[open])?.[1] ?? "```"
    let close = open + 1
    while (close < end) {
      const marker = /^\s*(`{3,}|~{3,})\s*$/.exec(lines[close])?.[1]
      if (marker && marker[0] === opener[0] && marker.length >= opener.length) break
      close++
    }
    const first = lines.slice(open + 1, close).find((line) => line.trim())?.trim() ?? ""
    if (!MERMAID_FLOWCHART.test(first)) continue
    // 没收尾的图就换到节末
    return [...lines.slice(0, open), ...chart, ...lines.slice(Math.min(close + 1, end))].join(eol)
  }
  let tail = end
  while (tail > start + 1 && !lines[tail - 1].trim()) tail--
  return [...lines.slice(0, tail), "", ...chart, ...(end < lines.length ? [""] : []), ...lines.slice(end)].join(eol)
}
