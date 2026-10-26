import { BladeApiError } from "@blade-hq/agent-client"
import { isLocalConnectorName } from "@blade-hq/agent-client/internal"
import { getClient } from "@/agent/api/client"
import type { SessionPluginConfigState } from "@blade-hq/agent-client/internal"
import type { PluginConnectorSelection } from "@blade-hq/agent-react/internal"
import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"
import { toast } from "sonner"

/**
 * 首页待选连接器的草稿与「首条消息前配置」编排。
 *
 * 首页没有 sessionId，所以开关**只记下本次输入的待选**：不激活、不建会话、不启沙盒、
 * 不连 MCP。真正的准备发生在会话创建之后、首条消息之前——缺必填配置时把首条消息
 * 停下来让用户填，填完才提交激活并只发送一次。
 *
 * 用全局 store 而不是 React context：草稿的**读方（`useCreateSession`）在首页组件
 * 顶层**，而配置弹窗的宿主在页面更下面，context 只能沿树向下传，读方永远拿不到。
 * 同一个事实有两个位置，迟早会分叉——store 没有这个位置问题。
 *
 * 取消配置则放弃这次启用：不提交 activation、不自动发送，输入与附件都留着；用户
 * 移除待选项后可以再发一次，而那一刻不会再建第二个会话（暂存的会话会被复用）。
 */

export interface ConfiguringPlugin {
  sessionId: string
  name: string
  displayName: string | null
  icon: string | null
}

interface PendingConnectorsState {
  pendingPlugins: PluginConnectorSelection[]
  excludedComputers: string[]
  configuring: ConfiguringPlugin | null
  setPendingPlugins: (next: PluginConnectorSelection[]) => void
  setExcludedComputers: (next: string[]) => void
  prepareForFirstMessage: (sessionId: string, plugins: PluginConnectorSelection[]) => Promise<boolean>
  activateForFirstMessage: (sessionId: string, names: string[]) => Promise<string[]>
  applyExcludedComputers: (sessionId: string) => Promise<void>
}

let settleConfig: ((configured: boolean) => void) | null = null

const PENDING_STORAGE_KEY = "blade.pending-connectors"

function sanitizeSelections(raw: unknown): PluginConnectorSelection[] {
  if (!Array.isArray(raw)) return []
  const out: PluginConnectorSelection[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const { name, displayName, icon, iconSource } = entry as Record<string, unknown>
    if (typeof name !== "string" || !name.trim()) continue
    out.push({
      name,
      displayName: typeof displayName === "string" ? displayName : null,
      icon: typeof icon === "string" ? icon : null,
      iconSource: iconSource === "session" ? "session" : "account",
    })
  }
  return out
}

function sanitizeComputers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
}

export const usePendingConnectorsStore = create<PendingConnectorsState>()(
  persist(
    (set, get) => ({
      pendingPlugins: [],
  excludedComputers: [],
  configuring: null,

  setPendingPlugins: (next) => set({ pendingPlugins: next }),
  setExcludedComputers: (next) => set({ excludedComputers: next }),

  prepareForFirstMessage: async (sessionId, plugins) => {
    for (const plugin of plugins) {
      const label = plugin.displayName?.trim() || plugin.name
      let state: SessionPluginConfigState["state"]
      try {
        if (isLocalConnectorName(plugin.name)) {
          const connected = await getClient().connectors.read(plugin.name)
          if (connected.connection.status !== "connected") {
            toast.error(`请先在连接器中重新连接「${label}」`)
            return false
          }
          continue
        }
        const { config } = await getClient().sessions.prepareSessionPluginConfig(sessionId, plugin.name)
        state = config.state
      } catch {
        toast.error(`「${label}」暂时无法启用，请稍后重试`)
        return false
      }
      if (state === "not_required" || state === "configured") continue
      if (state !== "required") {
        toast.error(`「${label}」的配置声明有问题，这次没有启用它`)
        return false
      }
      const configured = await new Promise<boolean>((resolve) => {
        settleConfig = resolve
        set({ configuring: { sessionId, name: plugin.name, displayName: plugin.displayName, icon: null } })
      })
      if (!configured) return false
    }
    return true
  },

  activateForFirstMessage: async (sessionId, names) => {
    const activated: string[] = []
    for (const name of names) {
      try {
        const { plugin } = await getClient().sessions.setSessionPluginActivation(sessionId, name, true)
        if (plugin.active) activated.push(name)
        else toast.error(`「${name}」没能启用，首条消息仍会发出`)
      } catch {
        toast.error(`「${name}」没能启用，首条消息仍会发出`)
      }
    }
    return activated
  },

  applyExcludedComputers: async (sessionId) => {
    const excluded = get().excludedComputers
    const { computers } = await getClient().computers.list(sessionId)
    await Promise.all(
      computers.map(async ({ id, enabled }) => {
        const selected = !excluded.includes(id)
        if (enabled === selected) return
        try {
          await getClient().computers.setEnabled(sessionId, id, selected)
        } catch (error) {
          if (error instanceof BladeApiError && error.status === 404) return
          throw new Error("有一台电脑的对话设置未生效，请重试")
        }
      }),
    )
  },
}),
  {
    name: PENDING_STORAGE_KEY,
    storage: createJSONStorage(() => localStorage),
    partialize: (state) => ({
      pendingPlugins: state.pendingPlugins,
      excludedComputers: state.excludedComputers,
    }),
    merge: (persisted, current) => {
      const saved = persisted as Partial<PendingConnectorsState> | undefined
      return {
        ...current,
        pendingPlugins: sanitizeSelections(saved?.pendingPlugins),
        excludedComputers: sanitizeComputers(saved?.excludedComputers),
      }
    },
  },
),
)

export function useConfiguringPlugin(): ConfiguringPlugin | null {
  return usePendingConnectorsStore((state) => state.configuring)
}

export function finishPluginConfig(configured: boolean): void {
  usePendingConnectorsStore.setState({ configuring: null })
  const resolve = settleConfig
  settleConfig = null
  resolve?.(configured)
}
