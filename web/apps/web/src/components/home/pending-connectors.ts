import { getClient } from "@/agent/api/client"
import type { SessionPluginConfigState } from "@blade-hq/agent-client"
import type { PluginConnectorSelection } from "@blade-hq/agent-react"
import { create } from "zustand"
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

export const usePendingConnectorsStore = create<PendingConnectorsState>((set, get) => ({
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
}))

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
