import { describe, expect, it } from "vitest"
import {
  hubSolutionRegistryId,
  newSessionSolutionInput,
  publishedSolutionRefId,
  solutionIdFromRoute,
  solutionRouteSegment,
  solutionSessionListFilter,
} from "./solution-route"

describe("Solution route serialization", () => {
  it("keeps a Hub coordinate inside one URL segment", () => {
    const segment = solutionRouteSegment("org-a/expense-review")

    expect(segment).toBe("org-a%2Fexpense-review")
    expect(solutionIdFromRoute(segment)).toBe("org-a/expense-review")
  })

  it("keeps formal Hub and snapshot-compatible list filters separate", () => {
    expect(solutionSessionListFilter("expense-review", "acme/expense-review")).toEqual({
      solution_registry_id: "acme/expense-review",
    })
    expect(solutionSessionListFilter("temporary-upload", null)).toEqual({
      solution_id: "temporary-upload",
    })
  })

  it("derives Hub coordinates only from the structured source", () => {
    expect(hubSolutionRegistryId({ source: "hub", org: "acme", name: "foo" })).toBe(
      "acme/foo",
    )
    expect(hubSolutionRegistryId(null)).toBeNull()
    expect(hubSolutionRegistryId({ source: "builtin", name: "acme/foo" })).toBeNull()
  })

  it("serializes published refs only at API and route boundaries", () => {
    expect(publishedSolutionRefId({ source: "hub", org: "acme", name: "foo" })).toBe(
      "acme/foo",
    )
    expect(publishedSolutionRefId({ source: "builtin", name: "smart_bid" })).toBe(
      "smart_bid",
    )
  })

  it("copies temporary snapshots but refreshes formal sources", () => {
    expect(newSessionSolutionInput("draft", "session-1", null)).toEqual({
      kind: "session-snapshot",
      sourceSessionId: "session-1",
    })
    expect(
      newSessionSolutionInput("expense-review", "session-2", {
        source: "hub",
        org: "acme",
        name: "expense-review",
      }),
    ).toEqual({
      kind: "latest",
      solutionRef: { source: "hub", org: "acme", name: "expense-review" },
    })
    expect(
      newSessionSolutionInput("smart_bid", "session-3", {
        source: "builtin",
        name: "smart_bid",
      }),
    ).toEqual({
      kind: "latest",
      solutionRef: { source: "builtin", name: "smart_bid" },
    })
  })
})
