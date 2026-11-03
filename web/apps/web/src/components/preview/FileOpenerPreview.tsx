import { useBladeClient, useSessionStore } from "@/agent"
import { notifyWorkspaceFilesChanged } from "@/agent/runtime/session-effects"
import { useUiBridgeStore } from "@/agent/stores/ui-bridge-store"
import { BladeApiError } from "@blade-hq/agent-client"
import type { FileOpenerInstance } from "@blade-hq/agent-client/internal"
import { McpAppFrame, type McpAppFrameProps } from "@blade-hq/agent-react/internal"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/composites/select"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { fileExtension, type FileOpeningOption, type SessionPreviewFile } from "./file-openers"
import { PreviewLoading } from "./PreviewLoading"

// Observing a new revision never advances the baseline of an App's draft.
type OpenedFile = Omit<FileOpenerInstance, "file"> & {
  file: Omit<FileOpenerInstance["file"], "revision">
  latestRevision: string
  baseRevision?: string
}
function openedFile(instance: FileOpenerInstance): OpenedFile {
  const { revision, ...file } = instance.file
  return { ...instance, file, latestRevision: revision }
}

const preferenceKey = (path: string) => `blade:file-opener:${fileExtension(path)}`
function readPreference(path: string, options: FileOpeningOption[]): string {
  try {
    const saved = localStorage.getItem(preferenceKey(path))
    if (options.some((item) => item.key === saved)) return saved!
  } catch { /* Storage can be disabled by the browser. */ }
  return "preview"
}

async function failureMessage(error: unknown, fallback: string): Promise<string> {
  if (!(error instanceof BladeApiError)) return fallback
  switch (error.status) {
    case 401: return "登录已过期，请重新登录后再打开文件"
    case 403: return "暂时无法访问这份文件，请确认你有访问权限，并已连接所需插件"
    case 404: return "文件或打开工具已不可用，请在文件列表中确认后重新打开"
    case 409: {
      let hasCopy = false
      try {
        const body = await error.response.clone().json() as { output_path?: unknown }
        hasCopy = typeof body.output_path === "string" && body.output_path.startsWith("plugin-output/")
      } catch { /* A conflict response may not include a saved copy. */ }
      return hasCopy
        ? "这份文件已被其他人或智能体修改，你的修改没有覆盖它，已另存为一份副本。副本在文件列表的 plugin-output 文件夹中。点击“重新加载”查看最新内容。"
        : "这份文件已被其他人或智能体修改，你的修改没有覆盖它。请保留当前修改，再点击“重新加载”查看最新内容。"
    }
    default: return fallback
  }
}

async function isExpiredToken(error: unknown): Promise<boolean> {
  if (!(error instanceof BladeApiError) || error.status !== 403) return false
  try {
    const body = await error.response.clone().json() as { code?: unknown }
    return body.code === "file_opener_token_expired"
  } catch { return false }
}

export function FileOpenerPreview({ file: sessionFile, options, children }: {
  file: SessionPreviewFile
  options: FileOpeningOption[]
  children: ReactNode
}) {
  const client = useBladeClient()
  const { sessionId, path } = sessionFile
  const [selected, setSelected] = useState(() => readPreference(path, options))
  const [instance, setInstance] = useState<OpenedFile>()
  const [notice, setNotice] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [pendingCalls, setPendingCalls] = useState(0)
  const busy = pendingCalls > 0
  const instanceRef = useRef(instance)
  instanceRef.current = instance
  const option = options.find((item) => item.key === selected)
  const plugin = option?.plugin
  const opener = option?.opener.id
  const server = option?.opener.server
  const resource = option?.opener.resource
  const opening = useMemo(() => plugin && opener ? { plugin, opener, server, resource } : undefined,
    [plugin, opener, server, resource])
  useEffect(() => {
    if (selected !== "preview" && !opening) {
      setSelected("preview")
      setNotice("文件或打开工具已不可用，请在文件列表中确认后重新打开")
    }
  }, [selected, opening])
  const choose = (value: string) => {
    setSelected(value)
    setNotice(undefined)
    try { localStorage.setItem(preferenceKey(path), value) } catch { /* Optional preference. */ }
  }

  useEffect(() => {
    setInstance(undefined)
    if (!opening) return
    const controller = new AbortController()
    let disposed = false
    setLoading(true)
    const open = async () => {
      const { plugins } = await client.sessions.listSessionPlugins(sessionId, { signal: controller.signal })
      if (!plugins.some((item) => item.name === opening.plugin && item.active)) {
        await client.sessions.setSessionPluginActivation(sessionId, opening.plugin, true, { signal: controller.signal })
      }
      const opened = await client.sessions.openFileOpener(sessionId, {
        plugin: opening.plugin, opener: opening.opener, path,
      }, { signal: controller.signal })
      if (!disposed) setInstance(openedFile(opened))
    }
    void open().catch(async (error: unknown) => {
      const message = await failureMessage(error, "打开失败，请稍后重试")
      if (disposed) return
      setNotice(message)
      setSelected("preview")
    }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true; controller.abort() }
  }, [client, sessionId, path, opening])

  const isOpen = Boolean(instance)
  useEffect(() => {
    if (!isOpen || !opening) return
    const controller = new AbortController()
    let disposed = false
    let revision = 0
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId: string }>).detail
      if (detail.sessionId !== sessionId) return
      const current = ++revision
      const baseline = instanceRef.current?.latestRevision
      // The existing signal is deliberately coarse (companion files can also change).
      // Reopen for a fresh file hash and token, but keep the mounted App and its edits.
      void client.sessions.openFileOpener(sessionId, {
        plugin: opening.plugin, opener: opening.opener, path,
      }, { signal: controller.signal }).then((latest) => {
        if (disposed || current !== revision) return
        setInstance((previous) => previous && previous.latestRevision === baseline ? ({
          ...previous, token: latest.token,
          latestRevision: latest.file.revision,
        }) : previous)
      }).catch(async (error: unknown) => {
        const message = await failureMessage(error, "无法读取文件的最新内容，请切换到预览后重新打开")
        if (!disposed) setNotice(message)
      })
    }
    window.addEventListener("blade:workspace-files-changed", refresh)
    return () => {
      disposed = true
      controller.abort()
      window.removeEventListener("blade:workspace-files-changed", refresh)
    }
  // Subscribe only while the opening surface is visible; saves keep the same subscription.
  }, [client, sessionId, path, opening, isOpen])

  // biome-ignore lint/correctness/useExhaustiveDependencies: each file and opening choice owns its request lifetime.
  const lifetime = useMemo(() => ({ controller: new AbortController(), messages: new Set<string>() }), [sessionId, path, selected])
  useEffect(() => {
    lifetime.controller = new AbortController()
    setPendingCalls(0)
    return () => { lifetime.controller.abort() }
  }, [lifetime])
  const fileDetails = instance?.file
  const latestRevision = instance?.latestRevision
  const file = useMemo(() => fileDetails ? { ...fileDetails, revision: latestRevision! } : undefined, [fileDetails, latestRevision])
  const toolInput = useMemo(() => file ? { arguments: { file } } : undefined, [file])
  const callTool: McpAppFrameProps["callTool"] = async (params, extra) => {
    const opened = instanceRef.current
    if (!opened || lifetime.controller.signal.aborted) throw new Error("文件已关闭")
    setPendingCalls((count) => count + 1)
    const controller = new AbortController()
    const abort = () => controller.abort()
    const signals = [lifetime.controller.signal, extra.mcpReq.signal]
    for (const signal of signals) {
      if (signal.aborted) abort()
      else signal.addEventListener("abort", abort, { once: true })
    }
    const mode = params._meta?.["cn.com.bladeai.agent/file"]
    try {
      if (mode === "save" && !opened.baseRevision) {
        setNotice("请先加载文件内容，再保存修改")
        throw new Error("请先加载文件内容，再保存修改")
      }
      const request: Parameters<typeof client.sessions.callFileOpener>[1] = {
        token: opened.token,
        request_id: String(extra.mcpReq.id),
        name: params.name,
        arguments: params.arguments ?? {},
        ...(mode === "read" || mode === "save" ? { file: mode } : {}),
        ...(mode === "save" ? { base_revision: opened.baseRevision } : {}),
      }
      const invoke = (token: string) => client.sessions.callFileOpener(sessionId, { ...request, token }, { signal: controller.signal })
      let result: Awaited<ReturnType<typeof invoke>>
      try {
        result = await invoke(opened.token)
      } catch (error) {
        if (!await isExpiredToken(error)) throw error
        const renewed = await client.sessions.openFileOpener(sessionId, {
          plugin: opening!.plugin, opener: opening!.opener, path,
        }, { signal: controller.signal })
        controller.signal.throwIfAborted()
        // Only replace authorization: refreshing it must not reload the App or
        // advance either the draft baseline or the observed file revision.
        instanceRef.current = { ...instanceRef.current!, token: renewed.token }
        setInstance(instanceRef.current)
        result = await invoke(renewed.token)
      }
      if (!lifetime.controller.signal.aborted && !result.response.isError && result.file && (mode === "read" || mode === "save")) {
        const revision = result.file.revision
        // Publish before notifying other consumers; our own refresh then sees the
        // same revision and does not send another tool-input to the App.
        const current = instanceRef.current!
        instanceRef.current = { ...current, baseRevision: revision,
          latestRevision: mode === "save" ? revision : current.latestRevision }
        setInstance(instanceRef.current)
        setNotice(undefined)
        if (mode === "save") notifyWorkspaceFilesChanged(sessionId, { filePath: path })
      }
      return result.response as Awaited<ReturnType<NonNullable<McpAppFrameProps["callTool"]>>>
    } catch (error) {
      const message = mode === "save" && !opened.baseRevision
        ? "请先加载文件内容，再保存修改"
        : await failureMessage(error, mode === "save" ? "保存没有成功，请稍后重试" : "操作没有成功，请稍后重试")
      if (!lifetime.controller.signal.aborted) setNotice(message)
      throw new Error(message)
    } finally {
      for (const signal of signals) signal.removeEventListener("abort", abort)
      if (!lifetime.controller.signal.aborted) setPendingCalls((count) => count - 1)
    }
  }
  const sendMessage: McpAppFrameProps["sendMessage"] = async ({ content }, extra) => {
    if (lifetime.controller.signal.aborted || useSessionStore.getState().activeSessionId !== sessionId) throw new Error("会话已切换")
    const id = String(extra.mcpReq.id)
    if (lifetime.messages.has(id)) return {}
    if (JSON.stringify(content).length > 65536 || content.some((part) => part.type !== "text")) throw new Error("消息过长或包含不支持的内容，请缩短文字后重试")
    const text = content.map((part) => part.type === "text" ? part.text : "").join("\n")
    if (!text.trim()) throw new Error("请先填写消息内容")
    useUiBridgeStore.getState().addPendingContext(sessionId, { label: option!.pluginLabel, content: text })
    lifetime.messages.add(id)
    return {}
  }
  return <div className="flex h-full flex-col">
    <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-sm">
      <span>打开方式</span>
      <Select value={option ? selected : "preview"} onValueChange={choose} disabled={loading || busy}>
        <SelectTrigger aria-label="打开方式" className="w-auto min-w-32"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="preview">预览</SelectItem>
          {options.map((item) => <SelectItem key={item.key} value={item.key}>{item.opener.label}</SelectItem>)}
        </SelectContent>
      </Select>
      {busy && <output>正在处理</output>}
    </div>
    {notice && <p role="alert" className="border-b p-3 text-sm text-destructive">{notice}</p>}
    <div className="min-h-0 flex-1">
      {option ? instance ? <div inert={busy} aria-busy={busy}>
        <McpAppFrame html={instance.html} resourceMeta={instance.resourceMeta}
          title={instance.title} toolInput={toolInput} callTool={callTool} sendMessage={sendMessage} />
      </div> : <PreviewLoading /> : children}
    </div>
  </div>
}
