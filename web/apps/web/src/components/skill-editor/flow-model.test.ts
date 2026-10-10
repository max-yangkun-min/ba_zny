import { describe, expect, it } from "vitest"
import { flowFromCheck, flowNameFromPath, parseFlowYaml, stepLabel } from "./flow-model"

describe("parseFlowYaml", () => {
  it("builds the step tree with generated ids that skip inputs, like the backend", () => {
    const flow = parseFlowYaml(
      "main",
      [
        "inputs:",
        "  - name: s1",
        "steps:",
        "  - type: command",
        "    command: git log --since=monday",
        "  - id: fan",
        "    type: parallel",
        "    branches:",
        "      - - type: agent",
        "          prompt: 汇总研发",
        "      - - type: agent",
        "          prompt: 汇总反馈",
        "          skill: org/x",
        "  - id: gate",
        "    type: choice",
        "    command: test -s issues.md",
        "    then:",
        "      - type: agent",
        "        description: 标注异常",
        "        prompt: 写注意段",
        "    else_stop: true",
      ].join("\n"),
    )
    expect(flow.error).toBeUndefined()
    const [git, fan, gate] = flow.steps
    expect(git).toMatchObject({ id: "s2", type: "command", description: "" })
    expect(stepLabel(git)).toBe("git log --since=monday")
    expect(flow.inputs).toEqual(["s1"])
    expect(fan.branches?.map((branch) => branch[0].id)).toEqual(["s3", "s4"])
    expect(fan.branches?.[1][0].skill).toBe("org/x")
    expect(gate).toMatchObject({ type: "choice", elseStop: true })
    expect(gate.whenYes?.[0]).toMatchObject({ id: "s5", description: "标注异常" })
  })

  it("reads YAML the way the backend does: later duplicate key wins, yes/on are true", () => {
    const flow = parseFlowYaml(
      "main",
      [
        "steps:",
        "  - type: choice",
        "    command: test -f x",
        "    then:",
        "      - type: command",
        "        command: a",
        "        command: b",
        "    else_stop: yes",
      ].join("\n"),
    )
    expect(flow.error).toBeUndefined()
    expect(flow.steps[0].elseStop).toBe(true)
    expect(flow.steps[0].whenYes?.[0].command).toBe("b")
  })

  it("does not follow YAML anchors into an endless branch", () => {
    const flow = parseFlowYaml(
      "main",
      ["steps:", "  - &loop", "    id: fan", "    type: parallel", "    branches:", "      - - *loop", "      - - *loop"].join("\n"),
    )
    expect(flow.steps[0].branches?.[0][0].id).toBe("fan")
    expect(flow.steps[0].branches?.[0][0].branches).toBeUndefined()
  })

  it("refuses to expand alias-multiplied step lists", () => {
    const source = [
      "a: &a [{type: command, command: x}, {type: command, command: x}, {type: command, command: x}, {type: command, command: x}]",
      "steps:",
      ...Array.from({ length: 100 }, () => "  - {type: parallel, branches: [*a, *a, *a, *a, *a, *a, *a, *a]}"),
    ].join("\n")
    expect(parseFlowYaml("main", source).error).toMatch("步骤太多")
  })

  it("reports broken files instead of throwing", () => {
    expect(parseFlowYaml("main", "steps: [").error).toMatch("不是合法的 YAML")
    expect(parseFlowYaml("main", "- a").error).toBe("流程文件顶层必须是对象")
    expect(parseFlowYaml("main", "steps: []").error).toBe("流程必须包含非空 steps 数组")
  })

  it("recognizes flow file paths", () => {
    expect(flowNameFromPath("skill_data/flows/risk-scan.yaml")).toBe("risk-scan")
    expect(flowNameFromPath("flows/main.yaml")).toBe("main")
    expect(flowNameFromPath("skill_data/flows/Main.yaml")).toBeNull()
    expect(flowNameFromPath("skill_data/flows/notes.txt")).toBeNull()
  })
})

describe("flowFromCheck", () => {
  it("keeps the last good graph when a background refresh fails", () => {
    const data = { error: null, content: "steps:\n  - id: a\n    type: command\n    command: date\n" }
    expect(flowFromCheck("main", data, true)?.steps.map((step) => step.id)).toEqual(["a"])
    expect(flowFromCheck("main", undefined, true)?.error).toBe("读不到流程文件")
    expect(flowFromCheck("main", undefined, false)).toBeNull()
  })
})
