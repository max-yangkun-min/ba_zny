import type { SolutionAppUiConfig, SolutionAppField } from "@/agent"
import { sessionsApi, useSessionStore } from "@/agent"
import { useState, useCallback } from "react"
import { useLocation } from "wouter"
import {
  type NewSessionSolutionInput,
  solutionRouteSegment,
} from "@/lib/solution-route"
import { SolutionAppHeader } from "./SolutionAppHeader"

type Props = {
  solutionId: string
  sessionSolutionInput: NewSessionSolutionInput
  navigationSuffix: string
  uiConfig: SolutionAppUiConfig
}

export function SolutionAppCreate({
  solutionId,
  sessionSolutionInput,
  navigationSuffix,
  uiConfig,
}: Props) {
  const [, navigate] = useLocation()
  const [formValues, setFormValues] = useState<Record<string, string>>({})
  const [files, setFiles] = useState<File[]>([])
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = useCallback(async () => {
    setSubmitting(true)
    try {
      const intentField = uiConfig.create.sections
        .flatMap((s) => s.fields)
        .find((f): f is Extract<SolutionAppField, { kind: "textarea" }> => f.kind === "textarea")
      const intent = intentField ? formValues[intentField.id] || "" : ""

      const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
        intent,
        ...(sessionSolutionInput.kind === "latest"
          ? { solution_ref: sessionSolutionInput.solutionRef }
          : { solution_snapshot_session_id: sessionSolutionInput.sourceSessionId }),
      })
      const now = new Date().toISOString()
      const store = useSessionStore.getState()
      store.registerCreatedSession({
        id: sessionId,
        intent,
        status: "created",
        created_at: now,
        updated_at: now,
        solution_id: solutionId,
      })

      if (files.length > 0) {
        await sessionsApi.uploadFiles(sessionId, ".", files)
        const fileNames = files.map((f) => f.name)
        sessionStorage.setItem(`pending_files:${sessionId}`, JSON.stringify(fileNames))
      }

      navigate(`/sol/${solutionRouteSegment(solutionId)}/sess/${sessionId}`)
    } catch (err) {
      console.error("Failed to create session:", err)
    } finally {
      setSubmitting(false)
    }
  }, [formValues, files, solutionId, sessionSolutionInput, uiConfig, navigate])

  return (
    <div className="flex h-screen flex-col bg-background">
      <SolutionAppHeader
        uiConfig={uiConfig}
        title={uiConfig.create.title}
        backTo={`/sol/${solutionRouteSegment(solutionId)}${navigationSuffix}`}
        rightSlot={
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting}
            className="flex h-10 items-center rounded-xl bg-primary px-5 text-sm font-medium text-primary-foreground shadow-sm transition hover:bg-primary/90 disabled:opacity-50"
          >
            {submitting ? "创建中..." : uiConfig.create.submit_button}
          </button>
        }
      />
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl px-8 py-8">
          {uiConfig.create.sections.map((section) => (
            <section key={section.id} className="mb-4 overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="border-b border-border/50 bg-muted/30 p-5">
                <h2 className="text-xl font-semibold tracking-tight text-foreground">{section.title}</h2>
                {section.description && <p className="mt-1 text-sm text-muted-foreground">{section.description}</p>}
              </div>
              <div className="p-5">
                {section.fields.map((field) => (
                  <FieldRenderer
                    key={field.id}
                    field={field}
                    value={formValues[field.id] || ""}
                    onTextChange={(val) => setFormValues((prev) => ({ ...prev, [field.id]: val }))}
                    files={files}
                    onFilesChange={setFiles}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}

function FieldRenderer({
  field,
  value,
  onTextChange,
  files,
  onFilesChange,
}: {
  field: SolutionAppField
  value: string
  onTextChange: (val: string) => void
  files: File[]
  onFilesChange: (files: File[]) => void
}) {
  if (field.kind === "textarea") {
    return (
      <div>
        <label htmlFor={field.id} className="mb-2 block text-sm font-medium text-foreground">
          {field.label}
        </label>
        <textarea
          id={field.id}
          value={value}
          onChange={(e) => onTextChange(e.target.value)}
          placeholder={field.placeholder}
          className="h-20 w-full resize-none rounded-xl border border-border bg-muted/50 px-4 py-3 text-sm text-foreground transition placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/10"
        />
      </div>
    )
  }

  if (field.kind === "file-upload") {
    return (
      <div>
        <div
          className="mb-3 cursor-pointer rounded-2xl border-2 border-dashed border-border bg-muted/50 p-4 text-center transition hover:border-primary hover:bg-primary/5"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            const dropped = Array.from(e.dataTransfer.files)
            onFilesChange([...files, ...dropped])
          }}
        >
          <div className="text-sm font-medium text-foreground">拖拽文件到这里，或点击上传</div>
          {field.accept && (
            <div className="mt-1 text-xs text-muted-foreground">支持 {field.accept.join(", ")}</div>
          )}
          <div className="mt-3 flex items-center gap-2">
            <label htmlFor={`upload-${field.id}`}>
              <input
                id={`upload-${field.id}`}
                type="file"
                multiple
                accept={field.accept?.join(",")}
                onChange={(e) => {
                  const selected = Array.from(e.target.files ?? [])
                  onFilesChange([...files, ...selected])
                }}
                className="hidden"
              />
              <span className="inline-block cursor-pointer rounded-lg bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground transition hover:bg-primary/90">
                选择文件
              </span>
            </label>
            <label htmlFor={`upload-dir-${field.id}`}>
              <input
                id={`upload-dir-${field.id}`}
                type="file"
                // @ts-expect-error webkitdirectory is non-standard but widely supported
                webkitdirectory=""
                onChange={(e) => {
                  const selected = Array.from(e.target.files ?? [])
                  onFilesChange([...files, ...selected])
                }}
                className="hidden"
              />
              <span className="inline-block cursor-pointer rounded-lg border border-border px-4 py-1.5 text-sm font-medium text-foreground transition hover:bg-muted">
                选择文件夹
              </span>
            </label>
          </div>
        </div>

        {files.length > 0 && (
          <div className="space-y-1">
            {files.map((f, i) => (
              <div key={`${f.name}-${i}`} className="flex items-center justify-between rounded-lg bg-muted px-3 py-1.5 text-xs">
                <span className="truncate text-foreground">{f.name}</span>
                <button
                  type="button"
                  onClick={() => onFilesChange(files.filter((_, j) => j !== i))}
                  className="ml-2 text-muted-foreground hover:text-foreground"
                >
                  &times;
                </button>
              </div>
            ))}
          </div>
        )}

        {field.categories && (
          <div className="mt-3 grid grid-cols-3 gap-3">
            {field.categories.map((cat) => (
              <div
                key={cat.label}
                className="rounded-xl border border-border bg-muted/30 p-3"
              >
                <div className="mb-1 text-sm font-semibold text-foreground">{cat.label}</div>
                <p className="text-xs leading-5 text-muted-foreground">{cat.description}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return null
}
