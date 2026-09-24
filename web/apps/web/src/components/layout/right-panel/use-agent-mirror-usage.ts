import { useUiStore } from "@/agent"
import {
  isAgentBrowserShutdownToolCall,
  isAgentBrowserToolCall,
} from "@/agent/lib/agent-browser-command"
import {
  classifyAgentComputerLaunchOutcome,
  isAgentComputerToolCall,
} from "@/agent/lib/agent-computer-command"
import type { ChatMessage } from "@/agent/schemas/message"
import { isAppMirrorPopupOpen } from "@/components/app-mirror/popup-registry"
import { useEffect, useMemo, useState } from "react"

/**
 * 智能体有没有用过沙盒浏览器 / 电脑镜像（决定页签是否出现），以及此刻是否正在
 * 操作浏览器。从 RightPanel 原样搬出。
 */
export function useAgentMirrorUsage({
  activeSessionId,
  messages,
  isStreaming,
  appMirrorRunning,
}: {
  activeSessionId: string | null | undefined
  messages: ChatMessage[]
  isStreaming: boolean
  appMirrorRunning: boolean
}) {
  // 「AI 正在使用电脑」只在智能体真的开过沙盒里的浏览器之后才出现。判定直接读
  // 会话消息里的工具调用参数，所以流式和历史加载得出同一个结论。一旦成立就锁定，
  // 既避免长会话每帧重扫，也避免页签在智能体切换动作时闪现又消失。
  const [agentUsedBrowser, setAgentUsedBrowser] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换会话即重置，activeSessionId 是触发源
  useEffect(() => {
    setAgentUsedBrowser(false)
  }, [activeSessionId])
  useEffect(() => {
    if (agentUsedBrowser) return
    const used = messages.some((message) =>
      message.tool_calls?.some((toolCall) => isAgentBrowserToolCall(toolCall.arguments)),
    )
    if (used) setAgentUsedBrowser(true)
  }, [agentUsedBrowser, messages])
  // 「电脑镜像」标签：同 agentUsedBrowser，只有智能体真的启动过 computer 目标
  // 才出现。appmirrord 是无条件注入的（不像浏览器镜像有功能开关），所以不是
  // 「功能开没开」这层 health 探测；上面 appMirrorRunning 是「运行时状态」这层
  // 补充信号，两者取或——历史消息扫描到直接命令，或者查到 appmirrord 当前真有
  // 目标在跑，任一为真就锁定展示，不会因为目标后来被闲置回收又把标签页撤掉。
  const [agentUsedComputerMirror, setAgentUsedComputerMirror] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换会话即重置，activeSessionId 是触发源
  useEffect(() => {
    setAgentUsedComputerMirror(false)
  }, [activeSessionId])
  useEffect(() => {
    if (agentUsedComputerMirror) return
    // 只认参数命中 `computer launch` 还不够——必须是真的跑成功的那一次
    // （event-bridge.ts 的 _maybeRevealComputerMirrorPanel 是同一个判据，见
    // 那边头注释）：可执行文件缺失、不可执行、启动后随即退出这些 appmirrord
    // 侧的失败，Bash 工具调用本身仍然是 status:"done"（判据是
    // classifyAgentComputerLaunchOutcome 用输出里的成功标记做的完整判定，不是
    // 简单看这条 Bash 调用有没有报错），不看这个结果会把"启动失败过一次"也当成
    // "标签页应该永远出现"的理由，历史加载出一个从来没真正连上过画面的空标签页
    // （Codex review 指出）。
    //
    // 这里只排除明确的 "failed"，"unknown"（会话整理之后 result 被裁剪，见
    // classifyAgentComputerLaunchOutcome 头注释）也当作足够展示标签页——两种
    // 误判代价不对等：真正失败过的 launch 被误展示，用户点开顶多看到
    // AppMirrorViewer 自己的"未连接"空状态；真正成功过的 launch 被漏判，
    // 标签页直接消失，用户连"这个会话用过电脑镜像"这件事本身都看不到，后一种
    // 伤害更大（Codex review 指出）。
    const used =
      appMirrorRunning ||
      messages.some((message) =>
        message.tool_calls?.some((toolCall) => {
          if (!isAgentComputerToolCall(toolCall.arguments)) return false
          const outcome = classifyAgentComputerLaunchOutcome(toolCall)
          return outcome !== "failed" && outcome !== "pending"
        }),
      )
    if (used) setAgentUsedComputerMirror(true)
  }, [agentUsedComputerMirror, appMirrorRunning, messages])
  // 运行时发现电脑镜像时只提示更新，不抢占用户当前页签。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 只在触发时读一次判断弹窗归属，不是这个 effect 的触发源
  useEffect(() => {
    if (!appMirrorRunning) return
    const uiStore = useUiStore.getState()
    if (uiStore.activeRightTab === "app-mirror") return
    // 用户已经把「电脑镜像」拿到独立窗口里看着了（AppMirrorViewer 的「新窗口
    // 打开」按钮），面板这边的标签页和独立窗口是两块完全独立的画面，不需要
    // 再抢用户当前正看着的面板标签——真实反馈：agent 一操作镜像，面板就把
    // 用户手动切开的其它标签拽走，但用户其实一直在独立窗口里围观。
    if (activeSessionId && isAppMirrorPopupOpen(activeSessionId)) return
    uiStore.markRightPanelTabUnread("app-mirror")
  }, [appMirrorRunning])
  // 「AI 正在使用电脑」这句文案只在智能体**此刻**真的在操作浏览器时才该出现——
  // agentUsedBrowser 只管页签存不存在（历史上用过、粘住不消失，理由见上面注释），
  // 这里另外算一个当下是否活跃的信号，跟它分开。判定复用 ToolCallInfo.status（流式
  // 增量与历史重放共用同一个 builder 产出，两条路径天然一致，不需要另起一套状态）：
  // 有一条浏览器相关的工具调用还处于 pending 且不是纯 chrome shutdown。额外挂
  // isStreaming 兜底——会话流已经结束（比如刷新前中断）时不该显示"正在使用"。
  const agentBrowserActive = useMemo(() => {
    if (!isStreaming) return false
    return messages.some((message) =>
      message.tool_calls?.some(
        (toolCall) =>
          toolCall.status === "pending" &&
          isAgentBrowserToolCall(toolCall.arguments) &&
          !isAgentBrowserShutdownToolCall(toolCall.arguments),
      ),
    )
  }, [isStreaming, messages])

  return { agentUsedBrowser, agentUsedComputerMirror, agentBrowserActive }
}
