import { dryRunModelRequest } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { copyToClipboard } from "@/lib/utils"
import { Button } from "@blade-hq/ui/composites/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { Copy, FileJson, Loader2, SlidersHorizontal } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { diffLines } from "./json-line-diff"
import {
  draftRequestParamsFromForm,
  type InspectorTab,
  type ModelFormState,
  useDebouncedValue,
} from "./model-config-logic"

/**
 * 模型配置页右栏：保存后运行时读到的完整配置（配置 JSON），以及按当前表单构造的
 * 真实请求（请求预览，只预览不调用）。
 */
export function ModelInspectorPanel({
  active,
  compactAtAdmin,
  selectedId,
  modelForm,
  modelDirty,
  effectiveConfig,
  savedEffectiveConfig,
}: {
  active: boolean
  compactAtAdmin: boolean
  selectedId: string | null | undefined
  modelForm: ModelFormState
  modelDirty: boolean
  effectiveConfig: unknown
  savedEffectiveConfig: unknown
}) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("config")
  const draftRequestParams = useMemo(() => draftRequestParamsFromForm(modelForm), [modelForm])
  const debouncedDraftParams = useDebouncedValue(draftRequestParams, 500)

  const savedPreviewQuery = useQuery({
    queryKey: queryKeys.models.dryRunSaved(selectedId),
    enabled: active && inspectorTab === "request" && Boolean(selectedId),
    queryFn: () => dryRunModelRequest({ model_id: selectedId as string }),
  })
  const draftPreviewQuery = useQuery({
    queryKey: queryKeys.models.dryRunDraft(selectedId, debouncedDraftParams),
    enabled: active && inspectorTab === "request" && Boolean(selectedId) && modelDirty,
    queryFn: () =>
      dryRunModelRequest({ model_id: selectedId as string, draft_params: debouncedDraftParams }),
    placeholderData: keepPreviousData,
  })

  const requestPreview =
    (modelDirty ? draftPreviewQuery.data : savedPreviewQuery.data) ?? null
  const previewBaseline = modelDirty ? savedPreviewQuery.data : undefined
  const previewLoading =
    !requestPreview && (modelDirty ? draftPreviewQuery.isFetching : savedPreviewQuery.isFetching)
  const previewError = modelDirty ? draftPreviewQuery.error : savedPreviewQuery.error

  return (
        <aside className={`min-w-0 overflow-y-auto border-l border-border bg-background ${compactAtAdmin ? "max-[1360px]:col-span-2 max-[1360px]:border-l-0 max-[1360px]:border-t max-[1000px]:col-span-1" : "max-[1120px]:col-span-2 max-[1120px]:border-l-0 max-[1120px]:border-t max-[760px]:col-span-1"}`}>
          <Tabs value={inspectorTab} onValueChange={(value) => setInspectorTab(value as InspectorTab)} className="sticky top-0">
            <div className="border-b border-border p-4">
              <TabsList aria-label="检查器" className="flex rounded-xl bg-muted p-1">
                <TabsTrigger value="config" className={`flex-1 rounded-lg px-3 py-2 text-xs font-semibold ${inspectorTab === "config" ? "bg-background shadow-sm" : "text-muted-foreground"}`}><FileJson size={13} className="mr-1 inline" />配置 JSON</TabsTrigger>
                <TabsTrigger value="request" className={`flex-1 rounded-lg px-3 py-2 text-xs font-semibold ${inspectorTab === "request" ? "bg-background shadow-sm" : "text-muted-foreground"}`}><SlidersHorizontal size={13} className="mr-1 inline" />请求预览</TabsTrigger>
              </TabsList>
              <div className="mt-3 flex flex-wrap items-start justify-between gap-3">
                <p className="min-w-0 flex-1 text-[10px] leading-4 text-muted-foreground">{inspectorTab === "config" ? "当前表单保存后，运行时读取的完整配置。" : "与真实请求同源构造，随表单实时更新；只预览，不产生调用费用。"}</p>
                {modelDirty ? <span className="shrink-0 rounded-full bg-swf-warning-soft px-2 py-1 text-[9px] font-semibold text-swf-warning">未保存的模型修改</span> : null}
              </div>
            </div>

            <TabsContent value="config">
              <JsonInspector value={effectiveConfig} baseline={savedEffectiveConfig ?? undefined} onCopy={async () => { const copied = await copyToClipboard(JSON.stringify(effectiveConfig, null, 2)); toast[copied ? "success" : "error"](copied ? "已复制配置 JSON" : "复制失败，请手动选择文本") }} />
            </TabsContent>
            <TabsContent value="request">
                <div className="border-b border-border p-4">
                  <div className="mb-2 flex items-center justify-between"><span className="text-[10px] font-semibold">POST</span>{draftPreviewQuery.isFetching || savedPreviewQuery.isFetching ? <Loader2 size={11} className="animate-spin text-muted-foreground" /> : null}</div>
                  <div className="overflow-x-auto rounded-lg border border-border p-3 font-mono text-[10px]">{requestPreview?.request_url || (selectedId ? "正在构造请求预览" : "保存模型后生成请求预览")}</div>
                </div>
                {previewLoading ? <div className="flex items-center justify-center gap-2 p-10 text-xs text-muted-foreground"><Loader2 size={15} className="animate-spin" />正在构造请求</div> : null}
                {previewError ? <p className="p-4 text-xs text-destructive">{previewError.message || "无法生成请求预览"}</p> : null}
                {requestPreview ? (
                  <>
                    <details open className="border-b border-border"><summary className="cursor-pointer p-4 text-xs font-semibold">请求体</summary><JsonInspector value={requestPreview.request_body} baseline={previewBaseline?.request_body} compact onCopy={async () => { const copied = await copyToClipboard(JSON.stringify(requestPreview.request_body, null, 2)); toast[copied ? "success" : "error"](copied ? "已复制请求体" : "复制失败，请手动选择文本") }} /></details>
                    <details className="border-b border-border"><summary className="cursor-pointer p-4 text-xs font-semibold">构造依据</summary><JsonInspector value={requestPreview.decision_trace} baseline={previewBaseline?.decision_trace} compact onCopy={async () => { const copied = await copyToClipboard(JSON.stringify(requestPreview.decision_trace, null, 2)); toast[copied ? "success" : "error"](copied ? "已复制构造依据" : "复制失败，请手动选择文本") }} /></details>
                    <div className="bg-muted p-4 text-[10px] leading-4 text-muted-foreground"><b>构造说明</b><p className="mt-1">应用身份与会话亲和性请求头由运行时加入；真实密钥不会显示在预览中。</p></div>
                  </>
                ) : null}
            </TabsContent>
          </Tabs>
        </aside>
  )
}

function JsonInspector({
  value,
  baseline,
  onCopy,
  compact = false,
}: {
  value: unknown
  baseline?: unknown
  onCopy: () => void
  compact?: boolean
}) {
  const currentText = JSON.stringify(value, null, 2)
  const diff =
    baseline === undefined
      ? null
      : diffLines(JSON.stringify(baseline, null, 2).split("\n"), currentText.split("\n"))
  const hasChanges = diff?.some((line) => line.type !== "same") ?? false
  return (
    // 代码面板固定深色、不跟随主题（与设备页的终端命令块同理），slate 色是有意写死的。
    <div className="bg-slate-950 text-slate-100">
      <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5">
        <span className="text-[9px] text-slate-400">
          {hasChanges ? "高亮为未保存的修改，保存后恢复普通视图" : "只读 · 随表单更新"}
        </span>
        <Button
          type="button"
          onClick={onCopy}
          className="inline-flex items-center gap-1 text-[9px] font-semibold text-slate-300 hover:text-white"
        >
          <Copy size={11} /> 复制 JSON
        </Button>
      </div>
      <pre
        className={`overflow-auto p-4 font-mono text-[10px] leading-5 ${compact ? "max-h-[360px]" : "max-h-[calc(100vh-16rem)]"}`}
      >
        {hasChanges && diff
          ? diff.map((line, index) => (
              <div
                key={`${index}-${line.type}`}
                className={
                  line.type === "added"
                    ? "-mx-4 bg-swf-success-soft px-4 text-swf-success"
                    : line.type === "removed"
                      ? "-mx-4 bg-swf-danger-soft px-4 text-swf-danger"
                      : undefined
                }
              >
                {line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "}
                {line.text}
              </div>
            ))
          : currentText}
      </pre>
    </div>
  )
}

