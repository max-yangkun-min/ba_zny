import yaml from "js-yaml"
import { describe, expect, it } from "vitest"
import {
  countChanges,
  flowLevelProblems,
  flowMermaid,
  insertAt,
  moveTo,
  newStep,
  nextId,
  placementError,
  refsBefore,
  stepProblems,
  TOP,
  toFlowYaml,
  withFlowSection,
} from "./flow-draft"
import { parseFlowYaml } from "./flow-model"

const SOURCE = [
  "inputs:",
  "  - name: week",
  "    default: current",
  "steps:",
  "  - id: git",
  "    type: command",
  "    command: git log",
  "  - id: fan",
  "    type: parallel",
  "    branches:",
  "      - - id: dev",
  "          type: agent",
  "          prompt: 归纳 {{git}}",
  "      - - id: ops",
  "          type: agent",
  "          prompt: 读指标",
  "  - id: gate",
  "    type: choice",
  "    command: test -s issues.md",
  "    then:",
  "      - id: flag",
  "        type: agent",
  "        description: 标注 \"异常\" [重要]",
  "        prompt: 写注意段",
  "    else_stop: true",
  "result: \"{{gate}}\"",
].join("\n")

describe("flow draft", () => {
  it("writes back YAML the parser reads identically, keeping inputs and result", () => {
    const flow = parseFlowYaml("main", SOURCE)
    const again = parseFlowYaml("main", toFlowYaml(flow))
    expect(again.steps).toEqual(flow.steps)
    expect(again.extra).toEqual(flow.extra)
    const raw = yaml.load(toFlowYaml(flow)) as Record<string, unknown>
    expect(raw.result).toBe("{{gate}}")
    expect(Object.keys((raw.steps as Record<string, unknown>[])[2])).toContain("then")
  })

  it("writes YAML 1.1 booleans in inputs back as real booleans", () => {
    const flow = parseFlowYaml("main", "inputs:\n  - name: week\n    required: yes\nsteps:\n  - type: command\n    command: date\n")
    const raw = yaml.load(toFlowYaml(flow)) as { inputs: { required: unknown }[] }
    expect(raw.inputs[0].required).toBe(true)
  })

  it("enforces placement rules like the backend", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const inBranch = { parentId: "fan", key: 0 }
    expect(placementError(steps, inBranch, 1, "choice")).toMatch("分支里")
    expect(placementError(steps, inBranch, 1, "end")).toMatch("并行分支")
    expect(placementError(steps, TOP, 1, "end")).toMatch("最后")
    expect(placementError(steps, { parentId: "gate", key: "yes" }, 1, "end")).toBeNull()
    expect(moveTo(steps, "fan", inBranch, 0)).toBe(steps)
    expect(moveTo(steps, "gate", inBranch, 0)).toBe(steps)
    const moved = moveTo(steps, "ops", TOP, 0)
    expect(moved.map((step) => step.id)).toEqual(["ops", "git", "fan", "gate"])
  })

  it("assigns ids that skip inputs and existing steps", () => {
    const { steps } = parseFlowYaml("main", "inputs:\n  - name: s1\nsteps:\n  - id: s2\n    type: command\n    command: x\n")
    expect(nextId(steps, ["s1"])).toBe("s3")
  })

  it("only offers references that are guaranteed to have a value", () => {
    const { steps, inputs } = parseFlowYaml("main", SOURCE)
    expect(refsBefore(steps, "dev", inputs).map((ref) => ref.id)).toEqual(["week", "git"])
    const withEnd = insertAt(steps, TOP, 3, newStep("end", "done"))
    expect(refsBefore(withEnd, "done", inputs).map((ref) => ref.id)).toEqual(["week", "git", "dev", "ops", "fan", "gate"])
    expect(stepProblems(steps, { ...steps[0], command: "echo {{ops}}" }, inputs)).toEqual([
      "引用 {{ops}} 在这一步之前还没有值",
    ])
    expect(stepProblems(steps, newStep("agent", "x"), inputs)).toEqual(["提示词还没填"])
  })

  it("counts changes per step, not per keystroke or shifted index", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const added = insertAt(steps, TOP, 0, { ...newStep("command", "s1"), command: "date" })
    expect(countChanges(steps, added)).toBe(1)
    expect(countChanges(steps, moveTo(steps, "gate", TOP, 0))).toBe(1)
    expect(countChanges(steps, steps)).toBe(0)
    expect(countChanges(steps, moveTo(steps, "git", { parentId: "fan", key: 0 }, 0))).toBe(1)
    const fan = steps[1]
    expect(countChanges(steps, [steps[0], { ...fan, branches: [...(fan.branches ?? []), []] }, steps[2]])).toBe(1)
  })

  it("draws a Mermaid chart the SKILL.md validator accepts", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const chart = flowMermaid(steps)
    expect(chart.startsWith("flowchart TD")).toBe(true)
    expect(chart).not.toMatch(/[[({][^\])}\n]*"[^\])}\n]*[\])}]/)
    expect(chart).toContain("stop_gate([结束])")
    expect(chart).toContain("n_gate -->|否| stop_gate")
    expect(chart).toContain("n_gate -->|是| n_flag")
    expect(chart).toContain("n_git --> n_dev")
    expect(chart).toContain("n_git --> n_ops")
  })

  it("replaces only the chart in 执行流程 and keeps everything else", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const md = [
      "---",
      "name: 周报",
      "description: 生成周报",
      "---",
      "",
      "## 何时使用",
      "",
      "要周报时。示例：",
      "",
      "```markdown",
      "## 执行流程",
      "（这是示例，不是真的章节）",
      "```",
      "",
      "## 执行流程",
      "",
      "按固定流程跑，周次放进 inputs 的 week。",
      "",
      "```mermaid",
      "flowchart TD",
      "  a --> b",
      "## 不是标题（在代码块里）",
      "```",
      "",
      "### 失败时",
      "",
      "看日志。",
      "",
      "~~~text",
      "## 也不是标题",
      "~~~",
      "",
      "## 附注",
      "",
      "保留。",
    ].join("\n")
    const next = withFlowSection(md, steps)
    expect(next).toContain("```markdown\n## 执行流程\n（这是示例，不是真的章节）\n```")
    expect(next).toContain("按固定流程跑，周次放进 inputs 的 week。")
    expect(next).toContain("### 失败时\n\n看日志。")
    expect(next).toContain("~~~text\n## 也不是标题\n~~~")
    expect(next).toContain("## 附注\n\n保留。")
    expect(next).not.toContain("a --> b")
    expect(next).not.toContain("不是标题（在代码块里）")
    expect(next).toContain("n_git --> n_dev")
  })

  it("adds the workflow:run sentence when the section lacks it (placeholder template)", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const md = ["---", "name: x", "---", "", "## 执行流程", "", "```mermaid", "flowchart TD", "    A[开始] --> B[待完善]", "```", ""].join("\n")
    const next = withFlowSection(md, steps)
    expect(next).toContain("## 执行流程\n\n本技能按固定流程执行：调用工具 `workflow:run`")
    expect(next).not.toContain("待完善")
    expect(withFlowSection(next, steps)).toBe(next)
    const fencedOnly = ["## 执行流程", "", "```text", "workflow:run 示例", "```", ""].join("\n")
    expect(withFlowSection(fencedOnly, steps)).toContain("## 执行流程\n\n本技能按固定流程执行")
  })

  it("replaces the real chart, not a mermaid example nested in a longer fence", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const md = ["## 执行流程", "", "````markdown", "```mermaid", "flowchart TD", "  ex --> ample", "```", "````", "", "```mermaid", "flowchart TD", "  a --> b", "```", ""].join("\n")
    const next = withFlowSection(md, steps)
    expect(next).toContain("  ex --> ample")
    expect(next).not.toContain("a --> b")
  })

  it("replaces the flowchart, not another diagram before it", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const md = ["## 执行流程", "", "```mermaid", "sequenceDiagram", "  A->>B: hi", "```", "", "```mermaid", "flowchart TD", "  a --> b", "```", ""].join("\n")
    const next = withFlowSection(md, steps)
    expect(next).toContain("sequenceDiagram\n  A->>B: hi")
    expect(next).not.toContain("a --> b")
    expect(next.match(/```mermaid/g)).toHaveLength(2)
  })

  it("adds the chart when the section only has other diagrams", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const md = ["## 执行流程", "", "```mermaid", "sequenceDiagram", "  A->>B: hi", "```", ""].join("\n")
    const next = withFlowSection(md, steps)
    expect(next).toContain("sequenceDiagram\n  A->>B: hi")
    expect(next).toContain("n_git --> n_dev")
  })

  it("only takes a column-zero heading, like the backend validator", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const md = ["## 何时使用", "", "示例：", "", "    ## 执行流程", "    （缩进的代码示例）", "", "## 执行流程", "", "```mermaid", "flowchart TD", "  a --> b", "```", ""].join("\n")
    const next = withFlowSection(md, steps)
    expect(next).toContain("    ## 执行流程\n    （缩进的代码示例）\n\n## 执行流程")
    expect(next).not.toContain("a --> b")
    expect(next.match(/```mermaid/g)).toHaveLength(1)
  })

  it("ignores a 执行流程 line inside the frontmatter", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const md = ["---", "name: x", "description: |", "  ## 执行流程", "  写在描述里", "---", "", "## 执行流程", "", "```mermaid", "flowchart TD", "  a --> b", "```", ""].join("\n")
    const next = withFlowSection(md, steps)
    expect(next).toContain("description: |\n  ## 执行流程\n  写在描述里\n---")
    expect(next).not.toContain("a --> b")
    expect(next.match(/```mermaid/g)).toHaveLength(1)
    const odd = withFlowSection(md.replace("  写在描述里", "  ```"), steps)
    expect(odd.match(/## 执行流程/g)).toHaveLength(2)
    expect(odd).not.toContain("a --> b")
  })

  it("adds the chart (or the whole section) when missing, keeping CRLF", () => {
    const { steps } = parseFlowYaml("main", SOURCE)
    const noChart = withFlowSection("---\r\nname: x\r\n---\r\n\r\n## 执行流程\r\n\r\n照做。\r\n\r\n## 附注\r\n", steps)
    expect(noChart).toMatch(/照做。\r\n\r\n```mermaid\r\nflowchart TD\r\n/)
    expect(noChart).toMatch(/```\r\n\r\n## 附注/)
    expect(noChart.replace(/\r\n/g, "")).not.toContain("\n")
    const noSection = withFlowSection("---\nname: x\n---\n\n## 何时使用\n\n随时。", steps)
    expect(noSection).toMatch(/随时。\n\n## 执行流程\n\n本技能按固定流程执行.*\n\n```mermaid\n/)
  })

  it("keeps Mermaid-breaking characters out of labels and ids", () => {
    const { steps } = parseFlowYaml(
      "main",
      "steps:\n  - id: x\n    type: choice\n    command: /usr/bin/test -f a\n    then:\n      - type: agent\n        prompt: 通知@张三\n    else_stop: true\n  - id: x_stop\n    type: command\n    command: date\n",
    )
    const chart = flowMermaid(steps)
    expect(chart).toContain("n_x{／usr／bin／test -f a}")
    expect(chart).toContain("通知＠张三")
    expect(chart).toContain("stop_x([结束])")
    expect(chart).toContain("n_x_stop[date]")
  })

  it("flags what the backend would reject before writing", () => {
    const flow = parseFlowYaml("main", `${SOURCE}\n`)
    expect(flowLevelProblems({ ...flow, extra: { ...flow.extra, result: "{{flag}}" } })).toEqual([
      "引用 {{flag}} 在流程结果（result）里还没有值",
    ])
    expect(flowLevelProblems({ ...flow, steps: [] })).toContain("流程至少要一步")
    expect(stepProblems(flow.steps, { ...flow.steps[0], command: "echo {{ git }}" })).toEqual([
      "引用 {{ git }} 不是合法的步骤 id（花括号里不能有空格）",
    ])
    expect(stepProblems(flow.steps, { ...flow.steps[0], prompt: "{{nope}}" })).toEqual([])
  })
})
