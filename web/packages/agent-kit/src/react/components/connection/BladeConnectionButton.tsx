import type { BladeAuthenticatedUser, BladeConnectionError } from "../../../client"
import { cn } from "../../lib/utils"
import { useBladeConnection } from "../../hooks/use-blade-connection"

export interface BladeConnectionButtonProps {
  className?: string
  onConnected?: (user: BladeAuthenticatedUser) => void
  onError?: (error: BladeConnectionError) => void
}

export function BladeConnectionButton({
  className,
  onConnected,
  onError,
}: BladeConnectionButtonProps) {
  const connection = useBladeConnection()
  const busy =
    connection.status === "checking_service" ||
    connection.status === "waiting_for_authorization" ||
    connection.status === "connecting"
  const busyLabel =
    connection.status === "checking_service"
      ? "正在检查服务…"
      : connection.status === "waiting_for_authorization"
        ? "请在新窗口完成授权…"
        : "正在建立连接…"
  const label =
    connection.status === "connected"
      ? `已连接${connection.user?.display_name || connection.user?.username ? ` · ${connection.user.display_name || connection.user.username}` : ""}`
      : connection.status === "expired" && !connection.managedBySdk
        ? "接入 Token 已失效"
      : busy
        ? busyLabel
        : connection.status === "expired"
          ? "重新连接 Blade Agent"
          : "连接 Blade Agent"

  const handleClick = async () => {
    try {
      const user = await connection.connect()
      onConnected?.(user)
    } catch (error) {
      onError?.(error as BladeConnectionError)
    }
  }

  return (
    <button
      type="button"
      className={cn(
        "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border px-4 py-2 text-sm font-semibold transition-colors",
        connection.status === "connected"
          ? "border-emerald-200 bg-emerald-50 text-emerald-800"
          : "border-transparent bg-blue-600 text-white hover:bg-blue-700 disabled:cursor-wait disabled:opacity-70",
        className,
      )}
      disabled={
        busy ||
        connection.status === "connected" ||
        (connection.status === "expired" && !connection.managedBySdk)
      }
      onClick={() => void handleClick()}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-2 rounded-full",
          connection.status === "connected" ? "bg-emerald-500" : "bg-current opacity-70",
          busy && "animate-pulse",
        )}
      />
      {label}
    </button>
  )
}
