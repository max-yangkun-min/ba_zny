import { getClient } from "@/agent/api/client"
import { SessionPluginConfigDialog } from "@blade-hq/agent-react/internal"
import { finishPluginConfig, useConfiguringPlugin } from "./pending-connectors"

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
