import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { browserApi } from "./browser-api"
import {
  MANUAL_CONTROL_HEARTBEAT_MS,
  buildControllerId,
  controllerStorageKey,
  isPageReload,
} from "./browser-mirror-utils"

// 接管（手动模式）状态与 browserd 租约同步：controller id、start/stop 通知队列、
// 续约心跳、卸载兜底释放。
export function useManualControl(sessionId: string) {
  // 两个全局模式：Agent 模式（默认，画面只读——人在上面点/敲都不会转发到远端页面，
  // 也不会触发接管，面板照常跟着 agent 正操作的标签走）/ 手动模式（人已经显式点过
  // "手动模式"按钮，真正接管了输入，面板不再被 agent 的标签切换拽走）。切换只能靠
  // 这一个全局按钮，没有任何隐式触发（不因为点了画面、切了标签条、敲了键就自动
  // 接管）——之前有过按"人在画面里点/敲"自动切换的版本，会导致 agent 正在干活时
  // 被随手一点就打断，且很容易因为切标签条之类的操作把模式带到跟直觉不符的状态
  // （同一次会话，看 A 标签是"Agent 模式"、看 B 标签又变成"手动模式"）。用 ref
  // 供 WS 消息回调读取（避免闭包拿到过期值）；agentActiveRef 记住 agent 最近活跃
  // 标签，供切回时跳回。
  const [followPaused, setFollowPaused] = useState(false)
  const followPausedRef = useRef(false)
  // 标识"是我这个组件实例在接管"——同一会话可能同时开着两个浏览器标签/窗口
  // 都点了接管（比如手滑复制了标签、多端打开同一账号），browserd 按 controller
  // 集合而不是布尔值判断接管状态，任一实例退出只影响自己这一份登记，不会误
  // 解除另一个还在接管的实例（Codex review 抓到的真实 bug，见 PR #1755）。
  // 挂载时生成一次，贯穿整个实例生命周期不变（懒初始化：只在 ref 还没值时生成，
  // 不能用 useRef(buildControllerId()) ——那样每次渲染都会调用一次，只是结果被
  // 扔掉，但组件卸载重挂载之外没有意义地跑生成逻辑）。
  //
  // **刷新页面(不是卸载重挂载、是浏览器原生 reload)是这条规则的一个例外**：
  // 刷新丢的是整个 JS 上下文，卸载兜底 effect 来不及发出 stop（page unload
  // 期间网络请求不保证发得出去），新的组件实例又会生成一个全新的 controller
  // id——旧 id 在 browserd 那边挂着的租约没有任何东西能再释放它，agent 的
  // 写操作会被卡到租约过期（最长 manualControlLeaseTTL）才恢复，用户却看着
  // 一个显示"没在接管"的正常界面，毫无察觉（Codex review 抓到的真实 bug）。
  // 用 sessionStorage（生命周期正好是"这个标签页，刷新也保留，关闭标签页
  // 才清空"）在真正开始接管（pauseFollow）时把 id 记下来；下次挂载如果读到
  // 这个记录、且 isPageReload() 确认这次加载真的是刷新（不是复制标签页/带
  // opener 打开的同源新标签——它们同样会继承一份 sessionStorage 复制，但那
  // 是另一个独立标签，不该复用同一个 id，见 isPageReload 的注释），说明很
  // 可能是刚被刷新打断的上一个实例，用同一个 id 重新挂载（这样后续任何 stop
  // 都能命中同一份租约），并在下面的 effect 里主动补发一次 stop 清理它——
  // 不管当时是不是真的还有残留租约，stop 本身对不存在的租约是幂等空操作，
  // 补发这一次不会有副作用。
  const controllerIdRef = useRef<string>(undefined)
  const reusedControllerRef = useRef(false)
  if (controllerIdRef.current === undefined) {
    let stored: string | null = null
    if (isPageReload()) {
      try {
        stored = sessionStorage.getItem(controllerStorageKey(sessionId))
      } catch {
        stored = null // 隐私模式/存储被禁用时静默退化，跟旧行为一致
      }
    }
    if (stored) {
      controllerIdRef.current = stored
      reusedControllerRef.current = true
      try {
        sessionStorage.removeItem(controllerStorageKey(sessionId))
      } catch {
        // 清不掉也无妨：下次挂载重复读到、重复补发一次幂等的 stop，无副作用
      }
    } else {
      controllerIdRef.current = buildControllerId()
    }
  }
  useEffect(() => {
    if (reusedControllerRef.current) notifyManualControl("stop")
  }, [])
  useEffect(() => {
    followPausedRef.current = followPaused
  }, [followPaused])
  // 接管开始/结束都要显式通知 browserd（不再靠它被动推断输入事件时间戳）——
  // 会话级"人工驾驶"状态由这两个信号驱动，require_no_human_control 据此判断
  // agent 能不能继续操作浏览器（不分标签），见 docs/specs/260815-browser-takeover。
  // 本地 followPausedRef 始终是"画面要不要转发输入"的权威判断，不因通知失败
  // 回滚——通知失败不代表用户没有在物理上接管，只是 browserd 那道第二层防线
  // 暂时没跟上。但"最佳努力"不等于"彻底沉默"：失败重试几次，仍失败要明确告诉
  // 用户，不然用户以为已经接管/已经交还，agent 却可能在这个真空窗口里继续操作
  // 同一个标签（Codex review 抓到的真实并发风险，见 PR #1755）。
  //
  // manualControlGenRef 挡的是一条跟幂等无关的竞态（controller 幂等只保证"同一个
  // op 重复发不会被重复计数"，挡不住"顺序颠倒"）：start 还没落定（无论是第一次
  // 尝试还是重试延迟期间），用户退出接管或面板被卸载，紧跟着的 stop 请求如果
  // 并发发出、先一步落地成功，之后姗姗来迟的 start 成功会把这个 controller
  // 重新加回 browserd 的接管集合，跟本地早就已经交还的状态对不上，agent 会被
  // 这个幽灵状态永久卡住。
  //
  // 只挡"重试前判断是否过期"不够——第一次尝试本身也可能是在网络上正常飞着、
  // 还没收到响应，这时候发生的 stop 一样会跟它并发。所以用 manualControlQueueRef
  // 把每次调用串成一条队列：新调用必须等上一条调用完全落定（不管成功失败）
  // 才会真正发出网络请求，配合每次都先查 gen 是否仍是自己，过期的调用轮到
  // 自己时直接跳过、不再发请求——两条调用在网络层面不可能并发在途，也就不
  // 存在"谁先落地"这个问题了。多数情况下（没有失败重试）这个排队感知不到，
  // 只在真的失败重试时才会让后一个调用等一小会儿，用这点延迟换正确性是值得的。
  const manualControlGenRef = useRef(0)
  const manualControlQueueRef = useRef<Promise<void>>(Promise.resolve())
  const notifyManualControl = (op: "start" | "stop") => {
    const gen = ++manualControlGenRef.current
    const run = async () => {
      if (manualControlGenRef.current !== gen) return
      const attempts = 3
      for (let i = 0; i < attempts; i++) {
        if (manualControlGenRef.current !== gen) return
        try {
          // 录制封盘失败不再挂在这个响应上：录制现在是自己每秒轮询发现接管、
          // 自行收尾（见 browserd 的 overLimit），跟这次 start/stop 调用没有
          // 时序关系，错误改由 WS pong 消息统一投递（见下面 finalize_error 的
          // 处理），不管用户当时是不是还在接管、有没有再调这个端点都能看到。
          await browserApi(
            sessionId,
            "POST",
            `/manual-control/${op}?controller=${encodeURIComponent(controllerIdRef.current ?? "")}`,
          )
          return
        } catch {
          if (i < attempts - 1) await new Promise((r) => setTimeout(r, 400 * (i + 1)))
        }
      }
      if (manualControlGenRef.current !== gen) return
      toast.error(
        op === "start"
          ? "接管状态未能同步到服务端，agent 可能仍在操作浏览器，请重试"
          : "退出接管未能同步到服务端，agent 的操作可能仍被暂停，请重试",
      )
    }
    manualControlQueueRef.current = manualControlQueueRef.current.then(run)
  }
  // 退出接管：本地状态回到 Agent 模式并通知 browserd 释放租约。跳回 agent 活跃标签
  // 的那一步在调用方（BrowserMirror 的 resumeFollow）里做。
  const stopFollow = () => {
    followPausedRef.current = false
    setFollowPaused(false)
    notifyManualControl("stop")
  }
  const pauseFollow = () => {
    if (!followPausedRef.current) {
      followPausedRef.current = true
      setFollowPaused(true)
      notifyManualControl("start")
      // 记下这次接管用的 controller id，供刷新页面后的重新挂载识别、补发
      // 释放（见 controllerIdRef 的注释）。不在这里等 notifyManualControl 的
      // 结果——不管这次 start 请求最终成不成功，只要真进入了接管态就该记，
      // 反正 stop 对不存在的租约是幂等空操作，多记一次没有副作用。
      try {
        sessionStorage.setItem(controllerStorageKey(sessionId), controllerIdRef.current ?? "")
      } catch {
        // 存储不可用时静默跳过，退化成旧行为（刷新后无法识别残留租约）
      }
    }
  }
  // 面板关闭＝接管失去意义（人已经不在盯着这块画面了），必须主动交还控制权：
  // 本组件按 sessionId 整体 mount/unmount（RightPanel 用 key={activeSessionId}，
  // 切到面板里别的标签也可能直接把它卸载），卸载之后没有任何东西能再发 stop——
  // followPaused 状态下次挂载又从 false 起步，UI 看起来"没接管"，但 browserd
  // 那边其实还锁着，agent 的所有改写操作会被永久拒绝，用户却毫无察觉（Codex
  // review 抓到的真实死锁，见 PR #1755）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在卸载时跑一次；notifyManualControl 闭包读的 sessionId 在本实例生命周期内不会变（key={activeSessionId} 换会话是整个重挂载，不是同实例改 sessionId）
  useEffect(() => {
    return () => {
      if (followPausedRef.current) notifyManualControl("stop")
    }
  }, [])
  // 上面那条卸载兜底不够可靠：用户关标签页/刷新页面时 React 的 unmount 清理
  // 不保证跑，就算跑了，页面卸载期间一个普通 fetch 也不保证发得出去/发得
  // 完——这是最日常的"用完关标签页"就会踩到的场景，不是罕见的崩溃（Codex
  // review 抓到的真实 bug）。browserd 那边把接管状态做成了带 TTL 的租约
  // （见 human_control.go 的 manualControlLeaseTTL=90s），这里定期重发一次
  // start 当续约心跳——start 本来就是幂等的（同一个 controller 重复 start
  // 只是刷新时间戳），复用现成端点，不用新开一个心跳接口。心跳间隔明显小于
  // TTL，容忍一到两次心跳因为网络抖动没送到。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 心跳只依赖 followPaused 本身；notifyManualControl 闭包读的 sessionId 在本实例生命周期内不会变，写进依赖数组只会让 effect 在等价值上空转
  useEffect(() => {
    if (!followPaused) return
    const id = setInterval(() => notifyManualControl("start"), MANUAL_CONTROL_HEARTBEAT_MS)
    return () => clearInterval(id)
  }, [followPaused])
  return { followPaused, followPausedRef, notifyManualControl, pauseFollow, stopFollow }
}
