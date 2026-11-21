import { sessionsApi } from "@/agent"
import type { ReplayMode } from "@blade-hq/agent-client"
import { useQueryClient } from "@tanstack/react-query"
import { useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { getSessionRoute } from "./session-list-utils"
import type { SessionSolutionSelection } from "./session-list-utils"
import { ImportPreviewDialog } from "./SessionImportPreviewDialog"

export function useSessionImport(
  options: { selectedSolution?: SessionSolutionSelection | null } = {},
) {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const importFileRef = useRef<HTMLInputElement | null>(null)
  const [importing, setImporting] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [previewData, setPreviewData] = useState<sessionsApi.ImportPreview | null>(null)
  const [previewFile, setPreviewFile] = useState<File | null>(null)
  const selectedSolution = options.selectedSolution ?? null

  const importSessionFile = async (file: File) => {
    const name = file.name.replace(/\.zip$/i, "")
    const solutionOverride =
      selectedSolution?.kind === "published"
        ? { solution_ref: selectedSolution.solutionRef }
        : selectedSolution?.kind === "snapshot"
          ? { solution_snapshot_session_id: selectedSolution.snapshotSessionId }
          : undefined
    return sessionsApi.importSession(file, name, solutionOverride)
  }

  const handleImportFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ""
    if (files.length === 0) return

    if (files.length > 1) {
      setImporting(true)
      try {
        const results = await Promise.allSettled(files.map((file) => importSessionFile(file)))
        const failedCount = results.filter((result) => result.status === "rejected").length
        const importedCount = results.length - failedCount
        await queryClient.invalidateQueries({ queryKey: ["sessions"] })
        if (failedCount > 0) {
          toast.error(`已导入 ${importedCount} 个会话，${failedCount} 个导入失败`)
        } else {
          toast.success(`已导入 ${importedCount} 个会话`)
        }
      } finally {
        setImporting(false)
      }
      return
    }

    const file = files[0]
    setPreviewing(true)
    try {
      const preview = await sessionsApi.previewImport(file)
      setPreviewData(preview)
      setPreviewFile(file)
    } catch (err) {
      toast.error(`解析失败: ${(err as Error).message}`)
    } finally {
      setPreviewing(false)
    }
  }

  const handleConfirmImport = async (replayMode?: ReplayMode) => {
    if (!previewFile) return
    setImporting(true)
    try {
      const name = previewFile.name.replace(/\.zip$/i, "")
      const { session_id: sessionId } = replayMode
        ? await sessionsApi.importReplay(previewFile, { mode: replayMode, name })
        : await importSessionFile(previewFile)
      const session = await sessionsApi.getSession(sessionId)
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      toast.success("会话导入成功")
      setPreviewData(null)
      setPreviewFile(null)
      navigate(getSessionRoute(session))
    } catch (err) {
      toast.error(`导入失败: ${(err as Error).message}`)
    } finally {
      setImporting(false)
    }
  }

  const input = (
    <>
      <input
        ref={importFileRef}
        type="file"
        accept=".zip"
        multiple
        className="hidden"
        onChange={(event) => void handleImportFileChange(event)}
      />
      {previewData && previewFile ? (
        <ImportPreviewDialog
          fileName={previewFile.name}
          preview={previewData}
          importing={importing}
          onConfirm={(mode) => void handleConfirmImport(mode)}
          onCancel={() => {
            setPreviewData(null)
            setPreviewFile(null)
          }}
        />
      ) : null}
    </>
  )

  return {
    input,
    importing,
    previewing,
    openImportFile: () => importFileRef.current?.click(),
  }
}
