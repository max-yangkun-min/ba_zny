import { sessionsApi } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"

const POLL_INTERVAL = 3_000

/** "step1_situation" → 1；名字含 `.deprecated` 后缀（what-if 重跑失效版本）时返回 null 忽略。 */
function parseStepNumber(dirName: string): number | null {
  if (dirName.includes(".deprecated")) return null
  const m = dirName.match(/^step(\d+)/)
  return m ? Number.parseInt(m[1], 10) : null
}

export type StepEntry = {
  dirName: string
  files: { path: string; fileName: string }[]
}
export type StepFilesMap = Map<number, StepEntry>

const EMPTY_MAP: StepFilesMap = new Map()

async function fetchStepFiles(sessionId: string): Promise<StepFilesMap> {
  const dirs = await sessionsApi.listDir(sessionId, ".")
  const stepDirs = dirs.filter((d) => d.is_dir && parseStepNumber(d.name) != null)

  const result = new Map<number, StepEntry>()
  await Promise.all(
    stepDirs.map(async (dir) => {
      const stepNum = parseStepNumber(dir.name)!
      const files = await sessionsApi.listDir(sessionId, dir.path)
      result.set(stepNum, {
        dirName: dir.name,
        files: files.filter((f) => !f.is_dir).map((f) => ({ path: f.path, fileName: f.name })),
      })
    }),
  )
  return result
}

export function useOutputFiles(sessionId: string | null): StepFilesMap {
  const { data = EMPTY_MAP } = useQuery({
    queryKey: ["output-files", sessionId],
    queryFn: () => fetchStepFiles(sessionId!),
    enabled: !!sessionId,
    refetchInterval: POLL_INTERVAL,
  })
  return data
}
