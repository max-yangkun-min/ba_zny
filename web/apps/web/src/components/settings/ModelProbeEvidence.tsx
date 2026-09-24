import type { ProbeResult } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { AlertTriangle, Check, Copy, Minus, X } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { copyToClipboard } from "@/lib/utils"
import { httpEvidenceItems, requestAsCurl } from "./model-probe-logic"

const STATUS_STYLES = {
  pass: { icon: Check, className: "text-swf-success", label: "通过" },
  warn: { icon: AlertTriangle, className: "text-swf-warning", label: "注意" },
  fail: { icon: X, className: "text-destructive", label: "失败" },
  skip: { icon: Minus, className: "text-muted-foreground", label: "跳过" },
} as const

/** 判定基准：宽松服务会静默吞掉未知参数，"没报错"不代表"参数生效"。 */
export function BackendKindNotice({ strict }: { strict: boolean | null }) {
  if (strict === null) return null
  if (strict) {
    return (
      <p className="rounded-md bg-muted/50 px-3 py-2 text-[11px] text-muted-foreground">
        这个服务会拒绝它不认识的参数，因此下面各项的判断是可靠的。
      </p>
    )
  }
  return (
    <p className="rounded-md border border-swf-warning/30 bg-swf-warning-soft px-3 py-2 text-[11px] text-swf-warning">
      这个服务会默默忽略它不认识的参数。因此下面各项不是靠"有没有报错"判断的，
      而是看返回内容里是否真的出现了对应效果。
    </p>
  )
}

export function ProbeRow({ result }: { result: ProbeResult }) {
  const [open, setOpen] = useState(false)
  const style = STATUS_STYLES[result.status]
  const Icon = style.icon
  const hasEvidence = result.request != null || result.response != null
  const requests = httpEvidenceItems(result.request)
  const responses = httpEvidenceItems(result.response)

  return (
    <li className="rounded-md border border-border px-3 py-2 text-xs">
      <div className="flex items-start gap-2">
        <Icon size={14} className={`mt-0.5 shrink-0 ${style.className}`} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{result.title}</span>
            <span className={`text-[11px] ${style.className}`}>{style.label}</span>
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {result.conclusion}
          </p>
          {result.detail ? (
            <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
              {result.detail}
            </p>
          ) : null}
          {hasEvidence ? (
            <Button
              type="button"
              onClick={() => setOpen(!open)}
              className="mt-1 text-[11px] text-primary underline"
            >
              {open ? "收起依据" : "查看依据"}
            </Button>
          ) : null}
          {open ? (
            <div className="mt-2 space-y-3">
              {requests.map((request, index) => {
                const response = responses[index] ?? null
                const curl = requestAsCurl(request)
                return (
                  <div
                    key={`${result.id}-${index}`}
                    className="overflow-hidden rounded border border-border"
                  >
                    <EvidenceBlock
                      title={requests.length > 1 ? `真实请求 ${index + 1}` : "真实请求"}
                      hint="可复制到外部工具复现请求；API_KEY 等凭据已替换为变量。"
                      value={curl || JSON.stringify(request, null, 2)}
                      copyLabel="复制请求"
                    />
                    {response ? (
                      <EvidenceBlock
                        title={requests.length > 1 ? `真实响应 ${index + 1}` : "真实响应"}
                        value={JSON.stringify(response, null, 2)}
                        copyLabel="复制响应"
                      />
                    ) : null}
                  </div>
                )
              })}
              {requests.length === 0 && responses.length > 0 ? (
                <EvidenceBlock
                  title="真实响应"
                  value={JSON.stringify(result.response, null, 2)}
                  copyLabel="复制响应"
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </li>
  )
}

function EvidenceBlock({
  title,
  hint,
  value,
  copyLabel,
}: {
  title: string
  hint?: string
  value: string
  copyLabel: string
}) {
  const copy = async () => {
    try {
      if (!(await copyToClipboard(value))) throw new Error("clipboard unavailable")
      toast.success(`${copyLabel}成功`)
    } catch {
      toast.error("复制失败，请手动选择文本")
    }
  }

  return (
    <section className="border-b border-border last:border-b-0">
      <div className="flex items-start justify-between gap-3 bg-muted/30 px-3 py-2">
        <div>
          <div className="text-[10px] font-semibold">{title}</div>
          {hint ? (
            <p className="mt-0.5 text-[9px] leading-4 text-muted-foreground">
              {hint}
            </p>
          ) : null}
        </div>
        <Button
          type="button"
          onClick={copy}
          className="inline-flex shrink-0 items-center gap-1 text-[10px] font-semibold text-primary"
        >
          <Copy size={11} />
          {copyLabel}
        </Button>
      </div>
      <pre className="max-h-72 overflow-auto bg-muted/15 p-3 font-mono text-[10px] leading-relaxed">
        {value}
      </pre>
    </section>
  )
}
