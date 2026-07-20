import { useEffect, useState } from "react"
import type { BladeAuthenticatedUser, BladeConnectionError } from "../../../client"
import { useBladeConnection } from "../../hooks/use-blade-connection"
import { cn } from "../../lib/utils"

export interface BladeConnectionPanelProps {
  className?: string
  onConnected?: (user: BladeAuthenticatedUser) => void
  onError?: (error: BladeConnectionError) => void
}

const STATUS_COPY = {
  checking_service: ["正在检查服务", "正在确认 Blade Agent 是否可用。"],
  service_unavailable: ["无法连接到 Blade Agent", "请检查服务地址或网络状态后重试。"],
  signed_out: ["尚未连接", "连接后即可在当前页面使用 Blade Agent。"],
  waiting_for_authorization: ["等待授权", "请在新窗口中确认账号并允许连接。"],
  connecting: ["正在建立连接", "授权已完成，正在验证账号。"],
  connected: ["已连接", "当前页面已经可以使用 Blade Agent。"],
  expired: ["登录已失效", "请重新连接 Blade Agent。"],
  configuration_error: ["服务地址需要调整", "请修改地址后重新检测。"],
} as const

export function BladeConnectionPanel({
  className,
  onConnected,
  onError,
}: BladeConnectionPanelProps) {
  const connection = useBladeConnection()
  const [draftUrl, setDraftUrl] = useState(connection.baseUrl)
  const [inputError, setInputError] = useState<string | null>(null)
  const [title, description] = STATUS_COPY[connection.status]
  const busy =
    connection.status === "checking_service" ||
    connection.status === "waiting_for_authorization" ||
    connection.status === "connecting"

  useEffect(() => setDraftUrl(connection.baseUrl), [connection.baseUrl])

  const connect = async () => {
    try {
      const user = await connection.connect()
      onConnected?.(user)
    } catch (error) {
      onError?.(error as BladeConnectionError)
    }
  }

  const applyAddress = () => {
    try {
      connection.setBaseUrl(draftUrl)
      setInputError(null)
    } catch (error) {
      setInputError(error instanceof Error ? error.message : "请输入有效的 HTTP(S) 地址。")
    }
  }

  return (
    <section
      className={cn(
        "w-full max-w-xl rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-sm",
        className,
      )}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={cn(
            "mt-1 size-3 shrink-0 rounded-full",
            connection.status === "connected"
              ? "bg-emerald-500"
              : connection.status === "service_unavailable" ||
                  connection.status === "configuration_error" ||
                  connection.status === "expired"
                ? "bg-amber-500"
                : "bg-blue-500",
            busy && "animate-pulse",
          )}
        />
        <div className="min-w-0 flex-1">
          <h2 className="m-0 text-base font-semibold">{title}</h2>
          <p className="mt-1 text-sm leading-6 text-slate-600">{description}</p>
          {connection.user && (
            <p className="mt-2 text-sm font-medium text-slate-800">
              {connection.user.display_name || connection.user.username}
            </p>
          )}
        </div>
      </div>

      <div className="mt-5">
        <label className="mb-1.5 block text-sm font-medium" htmlFor="blade-agent-base-url">
          Blade Agent 服务地址
        </label>
        <div className="flex gap-2">
          <input
            id="blade-agent-base-url"
            className="min-h-10 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
            inputMode="url"
            spellCheck={false}
            value={draftUrl}
            onChange={(event) => setDraftUrl(event.target.value)}
          />
          <button
            type="button"
            className="min-h-10 rounded-lg border border-slate-300 px-3 text-sm font-medium hover:bg-slate-50"
            onClick={applyAddress}
          >
            检测
          </button>
        </div>
        {inputError && <p className="mt-1.5 text-sm text-red-600">{inputError}</p>}
      </div>

      {connection.error && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {connection.error.message}
        </div>
      )}

      <div className="mt-5 flex flex-wrap gap-2">
        {connection.status === "connected" && connection.managedBySdk ? (
          <button
            type="button"
            className="min-h-10 rounded-lg border border-slate-300 px-4 text-sm font-semibold hover:bg-slate-50"
            onClick={() => void connection.disconnect()}
          >
            断开连接
          </button>
        ) : connection.status !== "connected" && connection.managedBySdk ? (
          <button
            type="button"
            className="min-h-10 rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-wait disabled:opacity-70"
            disabled={busy}
            onClick={() => void connect()}
          >
            {connection.status === "waiting_for_authorization"
              ? "等待授权…"
              : connection.status === "connecting"
                ? "正在连接…"
                : "连接 Blade Agent"}
          </button>
        ) : null}
        {(connection.status === "service_unavailable" || connection.status === "expired") && (
          <button
            type="button"
            className="min-h-10 rounded-lg border border-slate-300 px-4 text-sm font-semibold hover:bg-slate-50"
            onClick={() => void connection.retry()}
          >
            重新检测
          </button>
        )}
      </div>

      <details className="mt-5 border-t border-slate-200 pt-4 text-sm text-slate-600">
        <summary className="cursor-pointer font-medium text-slate-700">技术详情</summary>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2">
          <dt>服务地址</dt>
          <dd className="min-w-0 break-all text-slate-900">{connection.baseUrl}</dd>
          <dt>状态</dt>
          <dd className="text-slate-900">{connection.status}</dd>
          <dt>登录保存</dt>
          <dd className="text-slate-900">{connection.persistent ? "刷新后保留" : "仅当前页面"}</dd>
          <dt>凭据管理</dt>
          <dd className="text-slate-900">
            {connection.managedBySdk ? "由 SDK 管理" : "由接入方管理"}
          </dd>
          {connection.error && (
            <>
              <dt>错误类型</dt>
              <dd className="text-slate-900">{connection.error.code}</dd>
            </>
          )}
        </dl>
      </details>
    </section>
  )
}
