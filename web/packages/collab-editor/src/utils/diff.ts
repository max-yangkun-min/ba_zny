import { createPatch } from "diff"
import type { FileDiff } from "../types"

function normalizePatch(patch: string) {
  return patch.replace(/\s+$/, "")
}

function countDiffLines(diffText: string) {
  let additions = 0
  let deletions = 0

  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue
    }
    if (line.startsWith("+")) {
      additions += 1
      continue
    }
    if (line.startsWith("-")) {
      deletions += 1
    }
  }

  return { additions, deletions }
}

export function computeFileDiff(
  baseline: string,
  current: string,
  filePath: string,
): FileDiff | null {
  if (baseline === current) {
    return null
  }

  const patch = normalizePatch(createPatch(filePath, baseline, current))
  const { additions, deletions } = countDiffLines(patch)

  return {
    filePath,
    summary: `+${additions} 行, -${deletions} 行`,
    diff: patch,
  }
}

export function serializeDiffsForAgent(diffs: FileDiff[]) {
  if (diffs.length === 0) {
    return ""
  }

  const sortedDiffs = [...diffs].sort((left, right) =>
    left.filePath.localeCompare(right.filePath),
  )

  return [
    "<user_edits>",
    "用户在以下文件中进行了手工编辑：",
    "",
    ...sortedDiffs.flatMap((fileDiff) => [
      `## ${fileDiff.filePath} (${fileDiff.summary})`,
      "```diff",
      fileDiff.diff,
      "```",
      "",
    ]),
    "</user_edits>",
  ].join("\n")
}
