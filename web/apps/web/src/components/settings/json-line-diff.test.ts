import { describe, expect, it } from "vitest"
import { diffLines } from "./json-line-diff"

describe("diffLines", () => {
  it("marks unchanged content as same", () => {
    expect(diffLines(["a", "b"], ["a", "b"])).toEqual([
      { type: "same", text: "a" },
      { type: "same", text: "b" },
    ])
  })

  it("pairs a modified line as removed plus added", () => {
    expect(diffLines(['"max_tokens": 64000,'], ['"max_tokens": 32000,'])).toEqual([
      { type: "removed", text: '"max_tokens": 64000,' },
      { type: "added", text: '"max_tokens": 32000,' },
    ])
  })

  it("keeps surrounding context stable when a line is inserted", () => {
    expect(diffLines(["{", "}"], ["{", '"enabled": true,', "}"])).toEqual([
      { type: "same", text: "{" },
      { type: "added", text: '"enabled": true,' },
      { type: "same", text: "}" },
    ])
  })

  it("reports pure deletions", () => {
    expect(diffLines(["a", "b", "c"], ["a", "c"])).toEqual([
      { type: "same", text: "a" },
      { type: "removed", text: "b" },
      { type: "same", text: "c" },
    ])
  })
})
