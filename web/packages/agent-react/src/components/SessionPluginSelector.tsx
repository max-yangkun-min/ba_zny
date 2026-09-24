import type { BladeClient, SessionPluginActivation } from "@blade-hq/agent-client/internal"
import { useEffect, useState } from "react"
import { PluginConnectorList } from "./PluginConnectorList"
import { useSessionPluginActivation } from "./use-session-plugin-activation"

export interface SessionPluginSelectorProps {
  client: BladeClient
  sessionId: string
  className?: string
  side?: "top" | "bottom"
  onChange?: (plugin: SessionPluginActivation) => void
}

/** Shared selector for AgentChat and the built-in Web; no external query provider required. */
export function SessionPluginSelector(props: SessionPluginSelectorProps) {
  return <PluginSelectorState key={props.sessionId} {...props} />
}

function PluginSelectorState({ client, sessionId, className, side = "bottom", onChange }: SessionPluginSelectorProps) {
  const [open, setOpen] = useState(false)

  return (
    <div className={`relative text-xs ${className ?? ""}`}>
      <button
        type="button"
        disabled={!sessionId}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1"
      >
        会话插件
      </button>
      {open ? <PluginSelectorList client={client} sessionId={sessionId} side={side} onChange={onChange} /> : null}
    </div>
  )
}

function PluginSelectorList({
  client,
  sessionId,
  side,
  onChange,
}: {
  client: BladeClient
  sessionId: string
  side: "top" | "bottom"
  onChange?: (plugin: SessionPluginActivation) => void
}) {
  const controller = useSessionPluginActivation({ client, sessionId, onChange })
  const { reload } = controller

  // 展开才查询：收起时整个列表连同它的请求一起卸载。
  useEffect(() => {
    reload()
  }, [reload])

  return (
    <div
      className={`absolute left-0 z-40 my-2 max-h-72 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-3 text-[hsl(var(--popover-foreground))] shadow-lg ${
        side === "top" ? "bottom-full" : "top-full"
      }`}
    >
      {controller.listError ? (
        <button type="button" onClick={reload}>
          插件列表暂不可用，点击重试
        </button>
      ) : null}
      <PluginConnectorList
        client={client}
        sessionId={sessionId}
        items={controller.items}
        inFlight={controller.inFlight}
        busy={controller.busy}
        mutationError={controller.mutationError}
        onToggle={controller.toggle}
        onRetry={controller.retry}
        onEditConfig={controller.editConfig}
        configuring={controller.configuring}
        onConfigSaved={controller.onConfigSaved}
        onConfigClose={controller.onConfigClose}
        emptyText="尚未安装插件"
      />
    </div>
  )
}
