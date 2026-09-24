import type {
  BladeHubScenarioResource,
  CreateQuickScenarioPayload,
  PreviewUrlItem,
  QuickScenario,
  UpdateQuickScenarioPayload,
} from "@/agent"
import { useSkillIdFilter } from "@/agent/hooks/use-skills"
import { Button } from "@blade-hq/ui/composites/button"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { Download, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { BladeHubImportDialog, useBladeHubScenarioImport } from "./BladeHubImportDialog"
import { IconPickerPopover } from "@/components/common/IconPickerPopover"
import { LabelWithTip } from "./LabelWithTip"
import { CUSTOM_ICON_OPTIONS, DEFAULT_PROMPT_TEMPLATE } from "./scenario-config"
import { normalizePreviewRows, normalizeSkillList } from "./scenario-normalize"
import { SkillPicker } from "./SkillPicker"

export function CustomScenarioModal({
  onClose,
  onSubmit,
  submitting,
  errorText,
  initialScenario,
}: {
  onClose: () => void
  onSubmit: (payload: CreateQuickScenarioPayload | UpdateQuickScenarioPayload) => void
  submitting: boolean
  errorText: string | null
  initialScenario: QuickScenario | null
}) {
  const [name, setName] = useState(initialScenario?.name ?? "")
  const [promptTemplate, setPromptTemplate] = useState(initialScenario?.prompt_template ?? DEFAULT_PROMPT_TEMPLATE)
  const [selectedSkills, setSelectedSkills] = useState<string[]>(
    initialScenario ? normalizeSkillList(initialScenario.skills) : [],
  )
  const filterSkillIds = useSkillIdFilter()
  const [previewRows, setPreviewRows] = useState<Array<{ name: string; url: string }>>(
    initialScenario?.preview_urls.length
      ? initialScenario.preview_urls.map((item) => ({ name: item.name, url: item.url }))
      : [{ name: "", url: "" }],
  )
  const [initScript, setInitScript] = useState(initialScenario?.init_script ?? "")
  const [icon, setIcon] = useState(initialScenario?.icon || (CUSTOM_ICON_OPTIONS[0]?.value ?? "sparkles"))
  const [localError, setLocalError] = useState<string | null>(null)
  const hubImport = useBladeHubScenarioImport()
  const isEditMode = initialScenario !== null

  function importFromBladeHub(item: BladeHubScenarioResource) {
    setName(item.name || "")
    setPromptTemplate(item.prompt_template || DEFAULT_PROMPT_TEMPLATE)
    setSelectedSkills(normalizeSkillList(item.skills))
    setPreviewRows(
      item.preview_urls.length > 0
        ? item.preview_urls.map((preview) => ({ name: preview.name, url: preview.url }))
        : [{ name: "", url: "" }],
    )
    setInitScript(item.init_script || "")
    if (item.icon.trim()) {
      setIcon(item.icon.trim())
    }
    hubImport.setOpen(false)
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName) return
    setLocalError(null)

    let previewUrls: PreviewUrlItem[] = []
    try {
      previewUrls = normalizePreviewRows(previewRows)
    } catch (error) {
      setLocalError((error as Error).message)
      return
    }

    onSubmit({
      name: trimmedName,
      prompt_template: promptTemplate.trim() || DEFAULT_PROMPT_TEMPLATE,
      skills: selectedSkills,
      preview_urls: previewUrls,
      init_script: initScript.trim(),
      icon,
    })
  }

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
      >
        <DialogContent
          className="max-w-xl"
          showCloseButton={false}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          <div className="mb-4 flex items-center justify-between gap-3">
            <DialogTitle className="text-base font-semibold text-foreground">
              {isEditMode ? "编辑自定义常用语" : "新增自定义常用语"}
            </DialogTitle>
            <button
              type="button"
              onClick={hubImport.openDialog}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground hover:bg-accent"
            >
              <Download size={12} aria-hidden="true" />
              从BladeHub导入
            </button>
          </div>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="grid gap-1 md:grid-cols-[180px_1fr]">
            <div className="flex flex-col gap-1.5">
              <span className="text-sm text-muted-foreground">图标</span>
              <IconPickerPopover value={icon} onChange={setIcon} options={CUSTOM_ICON_OPTIONS} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="scenario-name" className="text-sm text-muted-foreground">
                常用语名称
              </label>
              <input
                id="scenario-name"
                className="rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：SQL 巡检"
                required
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="prompt-template"
              label="上下文模板"
              tip="使用 {user_input} 作为占位符。发送消息时会把用户输入填充到这个模板中。"
            />
            <textarea
              id="prompt-template"
              className="min-h-[64px] rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
              value={promptTemplate}
              onChange={(event) => setPromptTemplate(event.target.value)}
              placeholder={DEFAULT_PROMPT_TEMPLATE}
            />
          </div>

          <SkillPicker selectedSkills={selectedSkills} setSelectedSkills={setSelectedSkills} />

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="preview-url-name-0"
              label="预览地址"
              tip="每行填写一组 name 和 url，可新增多行。"
            />
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted p-2">
              {previewRows.map((row, index) => (
                <div key={index} className="grid grid-cols-[1fr_2fr_auto] gap-2">
                  <input
                    id={`preview-url-name-${index}`}
                    className="rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
                    value={row.name}
                    placeholder="名称"
                    onChange={(event) => {
                      const next = [...previewRows]
                      next[index] = { ...next[index], name: event.target.value }
                      setPreviewRows(next)
                    }}
                  />
                  <input
                    className="rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
                    value={row.url}
                    placeholder="https://example.com"
                    onChange={(event) => {
                      const next = [...previewRows]
                      next[index] = { ...next[index], url: event.target.value }
                      setPreviewRows(next)
                    }}
                  />
                  <button
                    type="button"
                    className="inline-flex items-center justify-center rounded-md border border-border px-2 text-muted-foreground hover:bg-accent"
                    onClick={() => {
                      if (previewRows.length === 1) {
                        setPreviewRows([{ name: "", url: "" }])
                        return
                      }
                      setPreviewRows(previewRows.filter((_, rowIndex) => rowIndex !== index))
                    }}
                    aria-label="删除预览地址行"
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              ))}

              <div>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground hover:bg-accent"
                  onClick={() => setPreviewRows((prev) => [...prev, { name: "", url: "" }])}
                >
                  <Plus size={12} aria-hidden="true" />
                  添加一行
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <LabelWithTip
              htmlFor="init-script"
              label="初始化脚本(实验功能,后续可能会关闭)"
              tip="可选字段。用于记录或生成会话初始化脚本内容，支持多行 bash 文本。"
            />
            <textarea
              id="init-script"
              className="min-h-[96px] rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
              value={initScript}
              onChange={(event) => setInitScript(event.target.value)}
              placeholder="#bash脚本，非必须\necho init"
            />
          </div>

          {(localError || errorText) && <p className="text-xs text-[hsl(var(--swf-danger))]">{localError ?? errorText}</p>}

          <div className="flex justify-end gap-2 pt-1">
            <Button
              type="button"
              onClick={onClose}
              className="rounded-lg px-4 py-2 text-sm text-muted-foreground hover:bg-muted"
            >
              取消
            </Button>
            <Button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
            >
              {submitting ? "提交中..." : isEditMode ? "保存修改" : "新增常用语"}
            </Button>
          </div>
        </form>
        </DialogContent>
      </Dialog>

      <BladeHubImportDialog state={hubImport} filterSkillIds={filterSkillIds} onImport={importFromBladeHub} />
    </>
  )
}
