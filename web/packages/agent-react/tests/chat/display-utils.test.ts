import { describe, expect, it } from "vitest"
import { formatToolFileName, getSkillNameFromFilePath, getToolDisplayLabel } from "../../src/chat/display-utils"

// 路径形态取自真实会话记录：绝对路径、相对路径、嵌套技能、技能编辑器工作区。
describe("getSkillNameFromFilePath", () => {
  it.each([
    [".agent/skills/default__IT环境开通/SKILL.md", "default__IT环境开通"],
    ["/workspace/.agent/skills/builtin/sf_ui_design_guide/SKILL.md", "sf_ui_design_guide"],
    [".agents/skills/strike/simulation/SKILL.md", "simulation"],
    ["./.claude/skills/coverage-scan/skill.md", "coverage-scan"],
    [".agent/skills/daily_report/COMMAND.md", "daily_report"],
    // Windows 原生 daemon 的反斜杠路径
    ["C:\\Users\\alice\\project\\.agent\\skills\\expense\\SKILL.md", "expense"],
  ])("%s 取出技能名", (filePath, expected) => {
    expect(getSkillNameFromFilePath(filePath)).toBe(expected)
  })

  it.each([
    // 技能编辑器的工作区，上级目录不是技能名
    "skill_data/SKILL.md",
    "/Users/me/workspace/0413-0204-manx/skill_data/SKILL.md",
    ".agent/skills/SKILL.md",
    "SKILL.md",
    "docs/specs/readme.md",
  ])("%s 不当作技能", (filePath) => {
    expect(getSkillNameFromFilePath(filePath)).toBeNull()
  })
})

describe("formatToolFileName", () => {
  it("技能入口文件显示技能名", () => {
    expect(formatToolFileName(".agent/skills/bid_generate/SKILL.md")).toBe("bid_generate")
  })

  it("普通文件仍显示文件名", () => {
    expect(formatToolFileName("reports/2026/年度总结.docx")).toBe("年度总结.docx")
  })

  it("Windows 路径也只显示文件名", () => {
    expect(formatToolFileName("C:\\Users\\reports\\年度总结.docx")).toBe("年度总结.docx")
  })
})

describe("getToolDisplayLabel", () => {
  const readCall = (args: Record<string, unknown>) => ({
    id: "call_1",
    name: "Read",
    arguments: JSON.stringify(args),
  })

  it("读技能入口文件时标出技能名", () => {
    expect(
      getToolDisplayLabel(
        readCall({ description: "了解报销流程", file_path: ".agent/skills/expense/SKILL.md" }),
      ),
    ).toBe("读取技能「expense」")
  })

  it("认 Read 的旧参数名 path", () => {
    expect(
      getToolDisplayLabel(
        readCall({ description: "了解报销流程", path: ".agent/skills/expense/SKILL.md" }),
      ),
    ).toBe("读取技能「expense」")
  })

  it("读普通文件保持原来的描述", () => {
    expect(getToolDisplayLabel(readCall({ description: "查看合同", file_path: "合同.pdf" }))).toBe(
      "查看合同",
    )
  })
})
