import { sessionsApi } from "@agent/core"
import { useEffect, useRef, useState } from "react"

const SKILL_DIR = "ships__航母编队多轴反舰饱和打击"
const OUTPUT_BASE = `.agent/skills/${SKILL_DIR}/output`
const POLL_INTERVAL = 3_000

/** "step1_situation" → 1 */
function parseStepNumber(dirName: string): number | null {
  const m = dirName.match(/^step(\d+)/)
  return m ? Number.parseInt(m[1], 10) : null
}

export type StepFilesMap = Map<number, { path: string; fileName: string }[]>

export function useOutputFiles(sessionId: string | null): StepFilesMap {
  const [stepFiles, setStepFiles] = useState<StepFilesMap>(new Map())
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    if (!sessionId) {
      setStepFiles(new Map())
      return
    }

    let cancelled = false

    async function poll() {
      try {
        const dirs = await sessionsApi.listDir(sessionId!, OUTPUT_BASE)
        const stepDirs = dirs.filter((d) => d.is_dir && parseStepNumber(d.name) != null)

        const result = new Map<number, { path: string; fileName: string }[]>()
        await Promise.all(
          stepDirs.map(async (dir) => {
            const stepNum = parseStepNumber(dir.name)!
            const files = await sessionsApi.listDir(sessionId!, dir.path)
            result.set(
              stepNum,
              files
                .filter((f) => !f.is_dir)
                .map((f) => ({ path: f.path, fileName: f.name })),
            )
          }),
        )

        if (!cancelled) setStepFiles(result)
      } catch {
        if (!cancelled) setStepFiles(new Map())
      }
    }

    void poll()
    intervalRef.current = setInterval(() => void poll(), POLL_INTERVAL)

    return () => {
      cancelled = true
      if (intervalRef.current) clearInterval(intervalRef.current)
    }
  }, [sessionId])

  return stepFiles
}
