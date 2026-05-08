import { AlertTriangle, Copy, Wrench } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { GLOBAL_ERROR_EVENT, type GlobalErrorDetail } from '@/lib/global-error'

function isInIframe(): boolean {
  try {
    return window.self !== window.top
  } catch {
    return false
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export function GlobalErrorDialog() {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<GlobalErrorDetail | null>(null)

  useEffect(() => {
    const handler = (event: Event) => {
      const customEvent = event as CustomEvent<GlobalErrorDetail>
      if (!customEvent.detail?.message) return
      setError(customEvent.detail)
      setOpen(true)
    }

    window.addEventListener(GLOBAL_ERROR_EVENT, handler)
    return () => {
      window.removeEventListener(GLOBAL_ERROR_EVENT, handler)
    }
  }, [])

  const summary = useMemo(() => {
    if (!error) return ''
    const parts = [error.message]
    if (error.source) parts.push(`source: ${error.source}`)
    if (error.status) parts.push(`status: ${error.status}`)
    return parts.join('\n\n')
  }, [error])

  const handleCopy = async () => {
    if (!summary) return
    const ok = await copyText(summary)
    if (!ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 2000)
  }

  const handleAiFix = () => {
    if (!summary || !isInIframe()) return
    window.parent.postMessage(
      {
        type: 'ai_fix_request',
        source: 'global_error_dialog',
        payload: { summary },
      },
      '*',
    )
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-[min(92vw,960px)] max-w-[min(92vw,960px)] rounded-2xl border border-gray-200 bg-white p-6 shadow-lg md:p-8">
        <div className="flex items-start gap-4">
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-amber-700">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <DialogHeader>
              <DialogTitle className="text-2xl font-semibold text-black">系统异常</DialogTitle>
              <DialogDescription className="text-sm leading-6 text-gray-700">
                接口调用失败，请根据以下信息排查问题。
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-2 text-sm">
              {error?.source ? <p className="text-gray-700">来源：{error.source}</p> : null}
              {error?.status ? <p className="text-gray-700">状态码：{error.status}</p> : null}

              <details className="group rounded-xl border border-gray-200 bg-gray-50 p-3">
                <summary className="cursor-pointer list-none text-sm font-medium text-black [&::-webkit-details-marker]:hidden">
                  <span className="group-open:hidden">查看详细错误</span>
                  <span className="hidden group-open:inline">收起详细错误</span>
                </summary>
                <pre className="mt-3 max-h-[min(52vh,520px)] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-gray-200 bg-white p-3 text-xs leading-6 text-black">
                  {error?.message ?? ''}
                </pre>
              </details>
            </div>

            <DialogFooter>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-2 rounded-full border border-gray-300 bg-white px-4 py-2 text-sm text-black transition-colors hover:bg-gray-100"
              >
                <Copy className="h-4 w-4" />
                {copied ? '已复制错误信息' : '复制错误信息'}
              </button>
              {isInIframe() ? (
                <button
                  type="button"
                  onClick={handleAiFix}
                  className="inline-flex items-center gap-2 rounded-full border border-gray-300 bg-white px-4 py-2 text-sm text-black transition-colors hover:bg-gray-100"
                >
                  <Wrench className="h-4 w-4" />
                  AI修复
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="inline-flex items-center gap-2 rounded-full bg-black px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90"
              >
                我知道了
              </button>
            </DialogFooter>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
