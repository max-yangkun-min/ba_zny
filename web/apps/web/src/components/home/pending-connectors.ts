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
  pendingComputers: string[]
  /** 正在等用户填配置的那个插件；null 表示没有。 */
  configuring: ConfiguringPlugin | null
  setPendingPlugins: (next: PluginConnectorSelection[]) => void
  setPendingComputers: (next: string[]) => void
  /**
   * 在首条消息前准备待选插件的配置。
   *
   * 返回 false 表示用户取消了配置（或配置读不出来），调用方必须放弃这次发送并且
   * 不提交任何激活。
   */
  prepareForFirstMessage: (sessionId: string, plugins: PluginConnectorSelection[]) => Promise<boolean>
  /** 全部配置就绪后启用它们；返回确实提交成功的插件名。 */
  activateForFirstMessage: (sessionId: string, names: string[]) => Promise<string[]>
  /** 提交首页待选电脑；失败不阻塞首条消息。 */
  applyPendingComputers: (sessionId: string) => Promise<void>
}

/** 弹窗的保存/取消要把等待解开，所以兑现函数放在闭包里。 */
let settleConfig: ((configured: boolean) => void) | null = null

/**
 * 待选项落 localStorage 的键（与仓库里其它持久化 store 同一命名风格）。
 *
 * 存的是「用户上次选了什么控件」，刷新或下次打开还在，不用重选一遍；发出去之后
 * 会清空（见 use-create-session 里 setPendingPlugins([])），所以它不会变成粘住的默认值。
 */
const PENDING_STORAGE_KEY = "blade.pending-connectors"

/** localStorage 里的东西可能被手改或是旧版本写的，读回来必须逐条过一遍形状。 */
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
  pendingComputers: [],
  configuring: null,

  setPendingPlugins: (next) => set({ pendingPlugins: next }),
  setPendingComputers: (next) => set({ pendingComputers: next }),

  prepareForFirstMessage: async (sessionId, plugins) => {
    for (const plugin of plugins) {
      const label = plugin.displayName?.trim() || plugin.name
      let state: SessionPluginConfigState["state"]
      try {
        const { config } = await getClient().sessions.prepareSessionPluginConfig(sessionId, plugin.name)
        state = config.state
      } catch {
        // 准备失败（包没准备好 / 商店不可用）一律不放行：宁可这次不启用，
        // 也不能先建会话再假装它已经生效。
        toast.error(`「${label}」暂时无法启用，请稍后重试`)
        return false
      }
      if (state === "not_required" || state === "configured") continue
      if (state !== "required") {
        // 声明不可用（error）不是"没有配置"，不能悄悄放行，也不能假装已启用。
        toast.error(`「${label}」的配置声明有问题，这次没有启用它`)
        return false
      }
      // 缺必填项：把首条消息停下来，等服务端真的有完整配置再继续。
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

  applyPendingComputers: async (sessionId) => {
    // 待选电脑是"待创建会话"的输入草稿，会话一建好就按现有接口提交；离线也能先登记。
    await Promise.all(
      get().pendingComputers.map(async (id) => {
        try {
          await getClient().computers.setEnabled(sessionId, id, true)
        } catch {
          toast.error("有一台电脑没能加入这次对话，可在连接器里重试")
        }
      }),
    )
  },
}),
  {
    name: PENDING_STORAGE_KEY,
    storage: createJSONStorage(() => localStorage),
    // 只存这两个草稿；configuring（正在等用户填配置的插件）是瞬时的，不落盘。
    partialize: (state) => ({
      pendingPlugins: state.pendingPlugins,
      pendingComputers: state.pendingComputers,
    }),
    // 读回来的东西不可信（手改、旧版本写的），一律过一遍形状再进 store。
    merge: (persisted, current) => {
      const saved = persisted as Partial<PendingConnectorsState> | undefined
      return {
        ...current,
        pendingPlugins: sanitizeSelections(saved?.pendingPlugins),
        pendingComputers: sanitizeComputers(saved?.pendingComputers),
      }
    },
  },
),
)

/** 弹窗宿主用：当前是否要弹配置，以及用户填完/关掉之后怎么落地。 */
export function useConfiguringPlugin(): ConfiguringPlugin | null {
  return usePendingConnectorsStore((state) => state.configuring)
}

/**
 * 兑现一次配置等待。
 *
 * `configured` 必须是服务端确认的"配置完整"，而不是"保存请求成功了"：保存成功但
 * 校验没过时插件仍要保持关闭。
 */
export function finishPluginConfig(configured: boolean): void {
  usePendingConnectorsStore.setState({ configuring: null })
  const resolve = settleConfig
  settleConfig = null
  resolve?.(configured)
}
