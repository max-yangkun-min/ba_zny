import { AlertTriangle, Copy, RefreshCcw } from 'lucide-react'
import { type ReactElement } from 'react'
import { AiFixButton } from './AiFixButton'

interface CrashViewProps {
  title: string
  message: string
  summary: string
  copied: boolean
  onCopy: () => void
  onRefresh: () => void
}

export function CrashView({
  title,
  message,
  summary,
  copied,
  onCopy,
  onRefresh,
}: CrashViewProps): ReactElement {
  return (
    <div className="flex min-h-screen items-center justify-center bg-white px-6 py-10">
      <div className="w-full max-w-2xl rounded-2xl border border-gray-200 bg-white p-8 shadow-lg">
        <div className="flex items-start gap-4">
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-amber-700">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1 space-y-3">
            <div className="space-y-1">
              <h1 className="text-2xl font-semibold text-black">{title}</h1>
              <p className="max-w-xl text-sm leading-6 text-gray-700">{message}</p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={onCopy}
                className="inline-flex items-center gap-2 rounded-full border border-gray-300 bg-white px-4 py-2 text-sm text-black transition-colors hover:bg-gray-100"
              >
                <Copy className="h-4 w-4" />
                {copied ? '已复制错误信息' : '复制错误信息'}
              </button>
              <AiFixButton
                errorContent={summary}
                className="inline-flex items-center gap-2 rounded-full border border-gray-300 bg-white px-4 py-2 text-sm text-black transition-colors hover:bg-gray-100"
              />
              <button
                type="button"
                onClick={onRefresh}
                className="inline-flex items-center gap-2 rounded-full bg-black px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90"
              >
                <RefreshCcw className="h-4 w-4" />
                刷新页面
              </button>
            </div>

            <details className="group rounded-xl border border-gray-200 bg-gray-50 p-3">
              <summary className="cursor-pointer list-none text-sm font-medium text-black [&::-webkit-details-marker]:hidden">
                <span className="group-open:hidden">查看详细错误</span>
                <span className="hidden group-open:inline">收起详细错误</span>
              </summary>
              <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-gray-200 bg-white p-3 text-xs leading-6 text-black">
                {summary}
              </pre>
            </details>
          </div>
        </div>
      </div>
    </div>
  )
}
