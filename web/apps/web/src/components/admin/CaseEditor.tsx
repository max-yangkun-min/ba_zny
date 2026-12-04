import { useState } from "react"
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query"
import { Button } from "@blade-hq/ui/components/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@blade-hq/ui/components/dialog"
import { listSessionsPaginated } from "@/agent/api/sessions"
import { listStoreSkills } from "@/agent/api/skills"
import { caseWrite, readCaseSource, uploadCaseCover, type HomeCase } from "@/agent/api/home-cases"
import { CaseCover } from "../home/CaseCover"

const PAGE_SIZE = 50
const COVER_LIMIT = 5 * 1024 * 1024
const fieldClass = "w-full rounded-md border bg-background p-2 text-sm"

export function CaseEditor({ item, onClose, onSaved }: {
  item?: HomeCase
  onClose: () => void
  onSaved: () => Promise<unknown>
}) {
  const [saved, setSaved] = useState(item)
  const [sessionId, setSessionId] = useState("")
  const [name, setName] = useState(item?.name ?? "")
  const [description, setDescription] = useState(item?.description ?? "")
  const [prompt, setPrompt] = useState(item?.prompt ?? "")
  const [skills, setSkills] = useState(item?.skills ?? [])
  const [files, setFiles] = useState<string[]>([])
  const [recordProcess, setRecordProcess] = useState(true)
  const [allFiles, setAllFiles] = useState(false)
  const [cover, setCover] = useState<File | null>(null)
  const [removeCover, setRemoveCover] = useState(false)
  const [fileError, setFileError] = useState("")
  const sessions = useInfiniteQuery({
    queryKey: ["sessions", "case-registration"],
    queryFn: ({ pageParam }) => listSessionsPaginated({ limit: PAGE_SIZE, offset: pageParam, sort: "activity" }),
    initialPageParam: 0,
    getNextPageParam: ({ total }, pages) => {
      const loaded = pages.reduce((count, page) => count + page.items.length, 0)
      return loaded < total ? loaded : undefined
    },
    enabled: !saved,
  })
  const source = useQuery({
    queryKey: ["case-source", sessionId],
    queryFn: ({ signal }) => readCaseSource(sessionId, signal),
    enabled: Boolean(sessionId) && !saved,
  })
  const market = useQuery({
    queryKey: ["unit-featured-skill-catalog"],
    queryFn: async ({ signal }) => {
      const result = await listStoreSkills({ signal })
      if (!result.ok) throw new Error("技能列表暂不可用")
      return result.skills.filter((skill) => skill.is_preset)
    },
  })
  const options = market.data ?? []
  const sourceFiles = source.data?.files ?? []
  const editable = Boolean(saved || source.data)
  const mutation = useMutation({
    mutationFn: async () => {
      const body = { name: name.trim(), description: description.trim(), prompt: prompt.trim(), skills }
      const record = saved
        ? await caseWrite<HomeCase>(`/${encodeURIComponent(saved.id)}`, "PUT", body)
        : await caseWrite<HomeCase>("", "POST", { ...body, session_id: sessionId, files, record_process: recordProcess })
      setSaved(record)
      if (cover) {
        try {
          await uploadCaseCover(record.id, cover)
        } catch {
          return false
        }
      } else if (removeCover) {
        await caseWrite(`/${encodeURIComponent(record.id)}/cover`, "DELETE")
      }
      return true
    },
    onSettled: onSaved,
    onSuccess: (coverSaved) => { if (coverSaved) onClose() },
  })
  const applySource = (id: string) => {
    setSessionId(id)
    setName(sessions.data?.pages.flatMap((page) => page.items).find((entry) => entry.id === id)?.intent?.slice(0, 80) ?? "")
    setPrompt("")
    setSkills([])
    setFiles([])
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !mutation.isPending) onClose() }}>
    <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{saved ? "编辑案例" : "登记案例"}</DialogTitle>
        <DialogDescription>发布前请检查提示词和所选成果，案例可供单位成员查看。</DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); mutation.mutate() }}>
        <fieldset disabled={mutation.isPending} className="space-y-4">
          {!saved && <div className="space-y-2">
            <label className="block text-sm">来源对话
              <select value={sessionId} className={fieldClass} onChange={(event) => applySource(event.target.value)}>
                <option value="">选择已完成的对话</option>
                {sessions.data?.pages.flatMap((page) => page.items).filter((entry) => entry.status === "completed").map((entry) =>
                  <option key={entry.id} value={entry.id}>{entry.intent || "未命名对话"}</option>,
                )}
              </select>
            </label>
            {sessions.isError && <Button type="button" variant="outline" size="sm" onClick={() => void sessions.refetch()}>对话暂不可用，点击重试</Button>}
            {sessions.hasNextPage && <Button type="button" variant="outline" size="sm" disabled={sessions.isFetchingNextPage} onClick={() => void sessions.fetchNextPage()}>加载更多对话</Button>}
            {sessionId && source.isPending && <p className="text-xs text-muted-foreground">正在读取对话</p>}
            {source.isError && <Button type="button" variant="outline" size="sm" onClick={() => void source.refetch()}>对话内容暂不可用，点击重试</Button>}
          </div>}
          {editable && <>
            <label className="block text-sm">标题<input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required /></label>
            <label className="block text-sm">说明<textarea className={fieldClass} value={description} onChange={(event) => setDescription(event.target.value)} maxLength={300} /></label>
            <label className="block text-sm">提示词<textarea className={fieldClass} rows={4} value={prompt}
              onChange={(event) => setPrompt(event.target.value)} maxLength={10000} required /></label>
            {!saved && source.data && <Button type="button" variant="outline" size="sm" onClick={() => {
              if (!source.data) return
              setPrompt(source.data.prompt.slice(0, 10000))
              setSkills(source.data.skills.slice(0, 30))
            }}>填入原对话提示词和技能</Button>}
            <div className="space-y-2">
              <label className="block text-sm">关联技能
                <select className={fieldClass} value="" disabled={skills.length >= 30} onChange={(event) => {
                  const value = event.target.value
                  if (value) setSkills([...skills, value])
                }}>
                  <option value="">{market.isError ? "技能列表暂不可用" : "添加精选技能"}</option>
                  {options.filter((skill) => !skills.includes(skill.id)).map((skill) => <option key={skill.id} value={skill.id}>{skill.display_name || skill.name}</option>)}
                </select>
              </label>
              <ul className="flex flex-wrap gap-1">
                {skills.map((id) => <li key={id}><Button type="button" size="sm" variant="outline" aria-label={`移除技能 ${id}`}
                  onClick={() => setSkills(skills.filter((value) => value !== id))}>{options.find((skill) => skill.id === id)?.display_name || id} ×</Button></li>)}
              </ul>
              {skills.length > 1 && <p className="text-xs text-muted-foreground">做同款时使用第一个关联技能。</p>}
            </div>
            {!saved && <div className="space-y-3">
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={recordProcess} onChange={(event) => setRecordProcess(event.target.checked)} />提供对话演示</label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm">成果文件（最多 12 个）</p>
                <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={allFiles} onChange={(event) => setAllFiles(event.target.checked)} />显示全部文件</label>
              </div>
              {source.data?.files_unavailable && <p className="text-xs text-muted-foreground">暂无法读取成果文件，可以仅登记对话内容。</p>}
              <div className="max-h-40 space-y-1 overflow-y-auto rounded border p-2">
                {sourceFiles.filter((file) => file.deliverable || allFiles || files.includes(file.path)).map((file) =>
                  <label key={file.path} className="flex items-start gap-2 text-sm">
                    <input type="checkbox" checked={files.includes(file.path)} disabled={!files.includes(file.path) && files.length >= 12}
                      onChange={(event) => setFiles(event.target.checked ? [...files, file.path] : files.filter((value) => value !== file.path))} />
                    <span className="break-all">{file.path}</span>
                  </label>,
                )}
                {!sourceFiles.length && <p className="text-xs text-muted-foreground">没有可选文件</p>}
              </div>
            </div>}
            {saved?.cover_url && !removeCover && <div className="flex items-center gap-2">
              <CaseCover item={saved} className="h-16 w-28 rounded" />
              <Button type="button" variant="outline" size="sm" onClick={() => { setRemoveCover(true); setCover(null) }}>移除封面</Button>
            </div>}
            <label className="block text-sm">封面（PNG、JPEG、WebP，最大 5 MiB）
              <input className={fieldClass} type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => {
                const next = event.target.files?.[0] ?? null
                const oversized = Boolean(next && next.size > COVER_LIMIT)
                setFileError(oversized ? "封面不能超过 5 MiB" : "")
                setCover(oversized ? null : next)
                if (oversized) event.target.value = ""
              }} />
            </label>
            {fileError && <p role="alert" className="text-sm text-destructive">{fileError}</p>}
          </>}
        </fieldset>
        {mutation.data === false && <p role="alert" className="text-sm text-destructive">案例已保存，封面上传失败，可重新上传</p>}
        {mutation.isError && <p role="alert" className="text-sm text-destructive">{mutation.error.message || "保存失败，请重试"}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={mutation.isPending} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={!editable || !name.trim() || !prompt.trim() || Boolean(fileError) || mutation.isPending}>
            {mutation.isPending ? "正在保存" : "保存案例"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
