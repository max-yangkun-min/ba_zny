import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { extractLatestPlanMessages } from "./extract-plan-messages"
import { PlanVisualization } from "./PlanVisualization"
import { parsePlanMessages } from "./parse-plan-messages"
import { SkillAnalysis } from "./phases/SkillAnalysis"
import { SkillDiscovery } from "./phases/SkillDiscovery"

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
})
