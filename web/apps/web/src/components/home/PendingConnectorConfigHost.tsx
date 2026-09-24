import { getClient } from "@/agent/api/client"
import { SessionPluginConfigDialog } from "@blade-hq/agent-react/internal"
import { finishPluginConfig, useConfiguringPlugin } from "./pending-connectors"

/**
 * 首页「首条消息前配置」弹窗的宿主。
 *
 * 状态在 store 里，所以宿主挂在哪一层都不影响正确性——只需要在首页那几个入口各挂
 * 一个。保存成功且服务端确认配置完整才算通过；取消、关掉、或保存后校验没过都按
 * 取消处理，插件保持关闭且不发送首条消息。
 */
export function PendingConnectorConfigHost() {
  const configuring = useConfiguringPlugin()
  if (!configuring) return null
  return (
    <SessionPluginConfigDialog
      client={getClient()}
      sessionId={configuring.sessionId}
      plugin={{
        name: configuring.name,
        display_name: configuring.displayName,
        icon: configuring.icon,
      }}
      onSaved={(state) => finishPluginConfig(state.state === "configured")}
      onClose={() => finishPluginConfig(false)}
    />
  )
}
