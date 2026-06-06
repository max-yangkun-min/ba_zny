import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { extractLatestPlanMessages } from "../../../../src/react/components/plan/./extract-plan-messages"
import { PlanVisualization } from "../../../../src/react/components/plan/./PlanVisualization"
import { parsePlanMessages } from "../../../../src/react/components/plan/./parse-plan-messages"
import { SkillAnalysis } from "../../../../src/react/components/plan/./phases/SkillAnalysis"
import { SkillDiscovery } from "../../../../src/react/components/plan/./phases/SkillDiscovery"

describe("PlanVisualization", () => {
  it("renders when optional array props are temporarily missing", () => {
    expect(() =>
      renderToStaticMarkup(
        <PlanVisualization
          messages={
            [
              {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "search-1",
                    name: "search_skills",
                    arguments: JSON.stringify({ query: "整理合同" }),
                    result: JSON.stringify([{ skill_id: "contract_review", description: "审阅合同" }]),
                    status: "done",
                  },
                ],
              },
            ]
          }
          allSkillNames={undefined}
        />,
      ),
    ).not.toThrow()
  })

  it("renders phase components defensively when array fields are absent in stale data", () => {
    expect(() =>
      renderToStaticMarkup(
        <SkillDiscovery
          intent="整理合同"
          searchResults={undefined as never}
          selectedSkills={undefined as never}
          allSkillNames={undefined as never}
          active
        />,
      ),
    ).not.toThrow()

    expect(() =>
      renderToStaticMarkup(<SkillAnalysis skills={undefined as never} active />),
    ).not.toThrow()
  })

  it("normalizes missing message arrays in plan parsers", () => {
    expect(parsePlanMessages(undefined as never).searchResults).toEqual([])
    expect(extractLatestPlanMessages(undefined as never)).toEqual([])
  })

  it("replays PLAN.yaml edits that use the replace-mode path argument", () => {
    const originalPlan = [
      "title: demo",
      "objective: ship it",
      "steps:",
      "  - label: old step",
      "",
    ].join("\n")
    const edited = parsePlanMessages([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "write-plan",
            name: "Write",
            arguments: JSON.stringify({ file_path: "PLAN.yaml", content: originalPlan }),
            result: "ok",
            status: "done",
          },
          {
            id: "edit-plan",
            name: "Edit",
            arguments: JSON.stringify({
              path: "PLAN.yaml",
              edits: [{ old_text: "old step", new_text: "new step" }],
            }),
            result: "ok",
            status: "done",
          },
        ],
      },
    ])

    expect(edited.parseError).toBeNull()
    expect(edited.plan?.root.children[0]?.label).toBe("new step")
  })

  it("replays fuzzy-whitespace PLAN.yaml edits from replace mode", () => {
    const originalPlan = [
      "title: demo",
      "objective: ship it",
      "steps:",
      "    - label: old step",
      "",
    ].join("\n")
    const edited = parsePlanMessages([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "write-plan",
            name: "Write",
            arguments: JSON.stringify({ file_path: "PLAN.yaml", content: originalPlan }),
            result: "ok",
            status: "done",
          },
          {
            id: "edit-plan",
            name: "Edit",
            arguments: JSON.stringify({
              path: "PLAN.yaml",
              edits: [
                {
                  old_text: "steps:\n  - label: old step",
                  new_text: "steps:\n    - label: new step",
                },
              ],
            }),
            result: "ok",
            status: "done",
          },
        ],
      },
    ])

    expect(edited.parseError).toBeNull()
    expect(edited.plan?.root.children[0]?.label).toBe("new step")
  })
})
