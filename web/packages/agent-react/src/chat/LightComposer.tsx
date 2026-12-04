import { X } from "lucide-react"
import { buildMessageContent } from "@blade-hq/agent-client/internal"
import { type ChangeEvent, useEffect, useRef, useState } from "react"
import { BladeApiError, normalizeMessageRefs, normalizePluginRefs, type PluginRef, type SkillRef } from "@blade-hq/agent-client"
import { useBladeClient } from "../context"
import { getPluginSuggestionItems, pluginRefsForSend } from "../rich-input/lib/plugin-suggestions"
import type { PluginSuggestionItem, PluginSuggestionError } from "../rich-input/extensions/plugin-mention"
import { ComposerAddMenu } from "../rich-input/ComposerAddMenu"
import { skillDisplayName } from "./lib/skill-name"
import { useChatEnvironment } from "./runtime/environment"
import { ChatInput } from "../components/ChatInput"
import type { ComposerProps } from "./customization"
import { useSessionHandle, useSessionState } from "./runtime/session-source"

type ComposerFile = {
  id: number
  sessionId: string
  name: string
  path?: string
  error?: string
}

// Consume one occurrence per selected skill, in selection order when labels match.
function skillsInDraft(refs: SkillRef[], text: string): SkillRef[] {
  const nextOffsets = new Map<string, number>()
  return refs.filter(({ label }) => {
    const mention = `@${label}`
    const start = text.indexOf(mention, nextOffsets.get(label) ?? 0)
    if (start === -1) return false
    nextOffsets.set(label, start + mention.length)
    return true
  })
}

/**
 * 轻输入（SDK 与 `<blade-chat>` 的默认输入框）使用 textarea 和共享加号菜单，
 * 保留通用插件条目选择以及 AgentSession 的文本、附件协作能力。
 */
export function LightComposer({
  sessionId,
  onSend,
  onStop,
  isStreaming,
  isCompacting,
  isStopping,
  queueWhileRunning,
  mode,
  onToggleMode,
  onOpenSkills,
  mergesWithPanelAbove,
  planPanel,
  placeholderText,
  planningPlaceholderText,
  className,
  innerClassName,
  maxWidthClassName,
  initialDraft,
  initialDraftKey,
}: ComposerProps) {
  const session = useSessionHandle(sessionId)
  const isWaitingForInput = useSessionState(sessionId, (state) => state.status === "waiting_for_input")
  const client = useBladeClient()
  const environment = useChatEnvironment()
  const [menuOpen, setMenuOpen] = useState(false)
  const [skillRefs, setSkillRefs] = useState<SkillRef[]>([])
  const [refs, setRefs] = useState<PluginRef[]>([])
  const [items, setItems] = useState<Array<PluginSuggestionItem | PluginSuggestionError>>([])
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [files, setFiles] = useState<ComposerFile[]>([])
  const fileInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const nextFileId = useRef(0)
  const currentFiles = files.filter((file) => file.sessionId === sessionId)
  const attachmentsBlocked = currentFiles.some((file) => !file.path)
  const restored = useRef<string | null>(null)

  const [value, setValue] = useState(initialDraft ?? "")
  const [draftKey, setDraftKey] = useState(initialDraftKey)
  if (draftKey !== initialDraftKey) {
    setDraftKey(initialDraftKey)
    if (initialDraft) setValue(initialDraft)
  }

  const [dismissed, setDismissed] = useState<string | null>(null)
  const match = value.match(/(?:^|\s)@([^@\s]*)$/)
  const query = match && value !== dismissed ? match[1] : null
  const candidates = items.filter((item): item is PluginSuggestionItem => item.kind === "plugin")
  useEffect(() => {
    setItems([])
    setSelectedIndex(0)
    if (query === null) return
    let current = true
    const timer = setTimeout(() => {
      void getPluginSuggestionItems(client, sessionId, query).then((result) => { if (current) setItems(result) })
    }, 150)
    return () => { current = false; clearTimeout(timer) }
  }, [client, client.token, sessionId, query])
  useEffect(() => {
    setRefs([])
    setSkillRefs([])
    if (!session) return
    const restore = () => {
      if (restored.current === sessionId) return
      const latest = [...session.getState().turns].reverse().find((turn) => turn.role === "user")
      if (!latest || latest.turn_id.startsWith("local-user-")) return
      restored.current = sessionId ?? null
      setRefs(normalizePluginRefs(latest.refs))
    }
    restore()
    return session.subscribe(restore)
  }, [session, sessionId])
  const select = (item: PluginSuggestionItem) => {
    const next = normalizePluginRefs([...refs, item])
    if (next.length > 20) return
    setRefs(next)
    setValue((prev) => prev.replace(/@[^@\s]*$/, `@${item.label} `))
    setItems([])
  }

  useEffect(() => {
    if (!session) return
    const offAttach = session.on("attachRequested", ({ label, content }) => {
      setValue((prev) => `${prev ? `${prev}\n\n` : ""}[${label}]\n${content}`)
    })
    const offInsert = session.on("insertTextRequested", ({ text }) => {
      setValue((prev) => (prev ? prev + text : text.replace(/^\n+/, "")))
    })
    return () => {
      offAttach()
      offInsert()
    }
  }, [session])

  async function addFiles(selection: File[]) {
    if (!sessionId || selection.length === 0) return
    const entries = selection.map((file) => ({ id: nextFileId.current++, sessionId, name: file.webkitRelativePath || file.name }))
    setFiles((previous) => [...previous, ...entries])
    const indices = new Map(entries.map((file, index) => [file.id, index]))
    try {
      const result = await client.sessions.uploadFiles(sessionId, ".", selection)
      const outcomes = new Map(result.results?.map((item) => [item.index, item]))
      setFiles((previous) => previous.map((file) => {
        const index = indices.get(file.id)
        if (index === undefined) return file
        const outcome = outcomes.get(index)
        return outcome?.path
          ? { ...file, path: outcome.path }
          : { ...file, error: outcome?.error || "上传失败，请移除后重新选择" }
      }))
    } catch (error) {
      const message = error instanceof BladeApiError ? error.message : "上传失败"
      setFiles((previous) => previous.map((file) => indices.has(file.id)
        ? { ...file, error: message }
        : file))
    }
  }

  function pickFiles(event: ChangeEvent<HTMLInputElement>) {
    const selection = Array.from(event.currentTarget.files ?? [])
    event.currentTarget.value = ""
    void addFiles(selection)
  }

  async function send(text: string, queueWhenRunning?: boolean) {
    if (attachmentsBlocked) return false
    const content = text || refs.map((ref) => `@${ref.label}`).join(" ")
    const message = currentFiles.length ? buildMessageContent(
      content,
      currentFiles.map((file) => ({ kind: "file", name: file.name, uploadedPath: file.path })),
    ) : content
    const messageRefs = normalizeMessageRefs([
      ...refs,
      ...skillsInDraft(skillRefs, text),
    ])
    const accepted = await onSend(message, { queueWhenRunning, refs: pluginRefsForSend(messageRefs, session?.getState().turns) })
    if (accepted && currentFiles.length) {
      const sent = new Set(currentFiles.map((file) => file.id))
      setFiles((previous) => previous.filter((file) => !sent.has(file.id)))
    }
    return accepted
  }

  return (
    <>
      {planPanel ? <div className={maxWidthClassName ? `mx-auto w-full ${maxWidthClassName}` : undefined}>{planPanel}</div> : null}
      {refs.length ? <div aria-label="选择的插件条目" className="flex flex-wrap gap-2 px-3 pt-2">{refs.map((ref) => <span key={JSON.stringify([ref.plugin, ref.server, ref.id])} className="rounded bg-[hsl(var(--muted))] px-2 py-1 text-xs">{ref.label}<button type="button" aria-label={`移除${ref.label}`} onClick={() => setRefs((prev) => prev.filter((item) => item !== ref))}> ×</button></span>)}</div> : null}
      {query !== null && items.length ? <fieldset aria-label="插件条目候选" className="m-0 min-w-0 border-0 px-3 py-2">{items.map((item, index) => item.kind === "plugin" ? <button type="button" aria-pressed={candidates[selectedIndex] === item} key={JSON.stringify([item.plugin, item.server, item.id])} onMouseDown={(event) => event.preventDefault()} onClick={() => select(item)} className={`flex w-full items-center gap-2 rounded px-2 py-1 text-sm hover:bg-[hsl(var(--muted))] ${candidates[selectedIndex] === item ? "bg-[hsl(var(--muted))]" : ""}`}>{item.icon ? <img src={item.icon} alt="" width={16} height={16} /> : null}{item.label}<span className="ml-auto text-xs text-[hsl(var(--muted-foreground))]">{item.display_name}</span></button> : <div key={index} className="text-xs">{item.message}</div>)}</fieldset> : null}
      {currentFiles.length > 0 && (
        <ul aria-label="待发送附件" className="flex flex-wrap gap-2 px-4 pb-2">
          {currentFiles.map((file) => (
            <li key={file.id} className="flex min-w-0 items-center gap-2 rounded-md bg-[hsl(var(--muted))] px-2 py-1 text-xs">
              <span className="truncate" title={file.name}>{file.name}</span>
              {file.error ? <span role="alert">{file.error}</span>
                : !file.path ? <output>上传中…</output> : null}
              <button
                type="button"
                aria-label={`移除附件 ${file.name}`}
                onClick={() => setFiles((previous) => previous.filter((item) => item.id !== file.id))}
              ><X size={14} aria-hidden="true" /></button>
            </li>
          ))}
        </ul>
      )}
      <ChatInput
        value={value}
        textareaRef={textarea}
        onValueChange={(text) => {
          setValue(text)
          setSkillRefs((current) => skillsInDraft(current, text))
        }}
        onSend={send}
        hasAttachments={refs.length > 0 || currentFiles.length > 0 || skillsInDraft(skillRefs, value).length > 0}
        attachmentsBlocked={attachmentsBlocked}
        attachmentPicker={
          <>
            {sessionId ? <>
              <input ref={fileInput} type="file" multiple hidden onChange={pickFiles} />
              <input ref={folderInput} type="file" multiple hidden onChange={pickFiles}
                {...{ webkitdirectory: "" }} />
            </> : null}
            <ComposerAddMenu
              onUploadFiles={sessionId ? () => fileInput.current?.click() : undefined}
              onUploadFolder={sessionId ? () => folderInput.current?.click() : undefined}
              mode={onToggleMode ? {
                planning: mode === "planning",
                onChange: (planning) => { if (planning !== (mode === "planning")) onToggleMode() },
                disabled: isStreaming || isCompacting,
              } : undefined}
              renderMode={environment.includeBuiltinSkills ? "developer" : (environment.renderMode ?? "normal")}
              onManageSkills={onOpenSkills}
              onSelectSkill={(skill) => {
                const label = skillDisplayName(skill)
                setSkillRefs((current) => [...current.filter((ref) => ref.id !== skill.skillId), { provider: "skill", id: skill.skillId, label }])
                setValue((current) => `${current.trimEnd()}${current.trim() ? " " : ""}@${label} `)
                requestAnimationFrame(() => {
                  const field = textarea.current
                  field?.focus()
                  field?.setSelectionRange(field.value.length, field.value.length)
                })
              }}
              connector={{ sessionId: sessionId ?? null }}
              open={menuOpen}
              onOpenChange={setMenuOpen}
            />
          </>
        }
        onKeyDown={(event) => {
          if (query === null || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === "Escape") { event.preventDefault(); setDismissed(value) }
          if (!candidates.length) return
          if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setSelectedIndex((prev) => (prev + (event.key === "ArrowDown" ? 1 : candidates.length - 1)) % candidates.length) }
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); select(candidates[selectedIndex]!) }
        }}
        onStop={() => void onStop()}
        isStreaming={isStreaming}
        isWaitingForInput={isWaitingForInput}
        isStopping={isStopping}
        queueWhileRunning={queueWhileRunning}
        mergesWithPanelAbove={mergesWithPanelAbove}
        placeholder={mode === "planning" ? planningPlaceholderText ?? placeholderText : placeholderText}
        className={className}
        innerClassName={innerClassName}
        queueKey={sessionId}
      />
    </>
  )
}
