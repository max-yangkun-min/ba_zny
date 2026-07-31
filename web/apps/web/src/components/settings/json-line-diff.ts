export interface DiffLine {
  type: "same" | "added" | "removed"
  text: string
}

/** 基于 LCS 的行级 diff。配置 JSON 只有几十行，O(n*m) 足够。 */
export function diffLines(before: string[], after: string[]): DiffLine[] {
  const n = before.length
  const m = after.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const result: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      result.push({ type: "same", text: before[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: "removed", text: before[i] })
      i++
    } else {
      result.push({ type: "added", text: after[j] })
      j++
    }
  }
  while (i < n) result.push({ type: "removed", text: before[i++] })
  while (j < m) result.push({ type: "added", text: after[j++] })
  return result
}
