// 沙盒浏览器镜像面板：把会话沙盒里 headless Chrome 的画面实时渲染到 <img>，可接管输入。
// 移植自 Roam(ttmux) frontend/src/BrowserView.tsx，适配 Blade：会话级路由
// /api/sessions/{sid}/browser/*、apiFetch/getAuthedUrl 鉴权、sonner 提示、直接中文文案。
//
// 协议见后端 browserd screencast.go：
//   收 二进制帧 [w:u16][h:u16][seq:u16][jpeg] | {type:'level'|'pong'|'error'|'newtab'|'copied'}
//   发 {type:'nav'|'ping'|'ack'|'mouse'|'wheel'|'key'|'emulate'|'quality'|'refresh'|'copy'|'paste'}
import { useSessionState } from "@/agent"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { BrowserAddressBar } from "./browser-mirror/BrowserAddressBar"
import { BrowserMirrorStyles } from "./browser-mirror/BrowserMirrorStyles"
import { BrowserTabBar } from "./browser-mirror/BrowserTabBar"
import { ImeProxy } from "./browser-mirror/ImeProxy"
import { ConnectingOverlay, DormantOverlay, HealthOverlay } from "./browser-mirror/StageOverlays"
import { TakeoverConfirmDialog } from "./browser-mirror/TakeoverConfirmDialog"
import { TakeoverFab } from "./browser-mirror/TakeoverFab"
import { browserApi } from "./browser-mirror/browser-api"
import { useBrowserHealth } from "./browser-mirror/use-browser-health"
import { useBrowserStream } from "./browser-mirror/use-browser-stream"
import { useBrowserTabs } from "./browser-mirror/use-browser-tabs"
import { useManualControl } from "./browser-mirror/use-manual-control"
import { useStageInput } from "./browser-mirror/use-stage-input"

export {
  BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE,
  isRetryableBrowserStreamError,
  isTerminalBrowserStreamError,
} from "./browser-mirror/browser-mirror-utils"

export function BrowserMirror({ sessionId }: { sessionId: string }) {
  const stageRef = useRef<HTMLDivElement>(null)
  const [stage, setStage] = useState({ w: 0, h: 0 })
  // 接管（手动模式）状态与 browserd 租约同步，两个全局模式的语义见 useManualControl。
  const { followPaused, followPausedRef, notifyManualControl, pauseFollow, stopFollow } =
    useManualControl(sessionId)
  // agent 最近活跃标签（WS 的 active 广播写入），退出接管时跳回。
  const agentActiveRef = useRef("")
  const health = useBrowserHealth(sessionId)
  const { tabs, setTabs, target, setTarget, newTab, closeTab, onUserTabClick, followNewTab } = useBrowserTabs({
    sessionId,
    health,
    followPausedRef,
  })
  const {
    imgRef,
    sizeRef,
    hasFrame,
    quality,
    changeQuality,
    levelName,
    vp,
    latency,
    bw,
    fps,
    recording,
    recordingElapsedMs,
    send,
  } = useBrowserStream({
    sessionId,
    target,
    health,
    setTabs,
    setTarget,
    followNewTab,
    followPausedRef,
    notifyManualControl,
    agentActiveRef,
  })
  const { imeRef, composingRef, imePos, ripples, dragRef, sendControl, onMouse, onMove, onWheel, onKey, flushIme } =
    useStageInput({ stageRef, imgRef, sizeRef, followPausedRef, send })
  const { connected, healthMsg, browserDormant, pollStopped, wakePending, wakeError, wakeBrowser } = health

  const resumeFollow = () => {
    stopFollow()
    const a = agentActiveRef.current
    // 无条件切回 agent 活跃标签：不能比较闭包里的 target——旧版本这里曾用定时器
    // 触发，闭包里的 target 可能已过期；现在是按钮直接调用，同理保留"无条件切"更稳。
    // React 对同值 setState 会 bail，已在该标签时不会多渲染/重连。
    if (a) setTarget(a)
  }
  // 接管前的确认：agent 这一轮还在跑（isStreaming）时才问，因为这时候接管一定会
  // 打断它正在做的事；agent 已经空闲，接管不影响任何人正在进行的操作，直接生效，
  // 不用多问一句——用户明确要求过这个区分，不是所有接管都要弹窗。
  const [confirmTakeoverOpen, setConfirmTakeoverOpen] = useState(false)
  const requestTakeover = () => {
    if (isStreaming) {
      setConfirmTakeoverOpen(true)
      return
    }
    pauseFollow()
  }
  // 接管期间，agent 开始新一轮、或用户往正在跑的这一轮追加了新消息，都算"人已经
  // 放手"的信号，要自动交还控制权——不能让"人之前随手留下的接管状态"卡住 agent
  // 接下来的操作。手动模式下鼠标键正按着（拖拽/框选中途）时如果直接切到 Agent
  // 模式，sendControl 会因为模式已经切过去而吞掉随后真实发生的 mouseup——远端
  // 页面收到过 mousePressed 却永远等不到配对的 mouseReleased，滑块/拖拽/框选类
  // 组件会卡在"按住"状态，直到下一次输入才可能被间接重置。切模式之前，趁还在
  // 手动模式（sendControl 还放行）先把这次按下补一个释放。
  const releaseTakeoverForNewInstruction = () => {
    const d = dragRef.current
    if (d.active) {
      sendControl({ type: "mouse", sub: "up", x: d.x, y: d.y, button: "left", buttons: 0, modifiers: 0 })
      d.active = false
    }
    resumeFollow()
  }
  // 信号一：isStreaming 的 false→true 跳变（开新一轮）。只在上升沿触发一次，
  // 不在持续 streaming 期间反复调用。
  const wasStreamingRef = useRef(false)
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  // biome-ignore lint/correctness/useExhaustiveDependencies: releaseTakeoverForNewInstruction 闭包读最新 ref，仅按 isStreaming 触发
  useEffect(() => {
    if (isStreaming && !wasStreamingRef.current && followPausedRef.current) {
      releaseTakeoverForNewInstruction()
    }
    wasStreamingRef.current = isStreaming
  }, [isStreaming])
  // 信号二：用户往这个会话追加了一条新消息（不管是不是开新一轮）。用户在 agent
  // 还在跑的时候接管（确认弹窗本来就支持这个场景），再往这一轮里追加消息时走的
  // 是 ChatView 的 append 路径（现在入的是服务端等待队列），不是 send——
  // isStreaming 全程保持 true 不会跳变，信号一完全感知不到（Codex review 抓到的
  // 真实 bug）。队列条目起跑时 chat:end → chat:start 会让 isStreaming 翻一次，
  // 那时信号一照常生效。这个计数只覆盖 send 的乐观占位：
  // addUserMessage 会往 turns 里加一条 role==="user"、turn_id 形如
  // local-user-* 的乐观占位记录，等服务端确认后再被换成真实 turn_id——这个
  // 前缀是本地这次发送动作独有的标记，只在"这个用户 turn 数量有没有增加"
  // 上判断不够精确：REST 历史加载（applySessionHistory）或断线重连补齐漏收的
  // 事件（_syncSessionTurnsFromHistory）用 setTurns 整体灌入 turns，同样会让
  // 用户 turn 数量增加，但那不是用户刚发的新指令，是把本来就存在只是本地还没
  // 加载到的历史数据补齐——用户接管发生在历史加载完成之前时会被这种灌入误判成
  // "用户发新消息了"，接管被平白无故解除（Codex review 二轮又抓到的真实
  // bug）。改成只数 local-user- 前缀的乐观占位记录：这个前缀只有本地这次
  // send 调用会产生，历史/重连补齐灌入的都是服务端已确认的真实
  // turn_id，不会被计入。
  const optimisticUserTurnCount = useSessionState(sessionId, (state) =>
    state.turns.reduce(
      (n, t) => (t.role === "user" && t.turn_id.startsWith("local-user-") ? n + 1 : n),
      0,
    ),
  )
  const userTurnCountRef = useRef(optimisticUserTurnCount)
  // biome-ignore lint/correctness/useExhaustiveDependencies: releaseTakeoverForNewInstruction 闭包读最新 ref，仅按 optimisticUserTurnCount 触发
  useEffect(() => {
    if (optimisticUserTurnCount > userTurnCountRef.current && followPausedRef.current) {
      releaseTakeoverForNewInstruction()
    }
    userTurnCountRef.current = optimisticUserTurnCount
  }, [optimisticUserTurnCount])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 工具栏的后退/前进/刷新/主页/地址栏导航都是 REST 调用（不经过 sendControl 那条
  // WS 路径），browserd 那边会把它们标记成"人在操作这个标签"（human_control.go）。
  // Agent 模式承诺"点击不会作用到页面上、不会打断 agent"，这几个按钮同样要守住这条
  // 承诺，不能只挡画面里的点击——不然按钮本身就是那堵"空气墙"上的一个洞。
  const act = async (suffix: string, body?: unknown) => {
    if (!target) return
    if (!followPausedRef.current) {
      toast.info("当前浏览器由 agent 操作，请先点\"接管\"再操作浏览器")
      return
    }
    try {
      await browserApi(sessionId, "POST", `/tabs/${target}/${suffix}`, body)
      send({ type: "refresh" })
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  return (
    <div
      className="browser-mirror"
      style={{ display: "flex", flexDirection: "column", height: "100%" }}
    >
      {/* 标签栏 */}
      <BrowserTabBar
        tabs={tabs}
        target={target}
        onTabClick={onUserTabClick}
        onCloseTab={closeTab}
        onNewTab={newTab}
      />
      <BrowserAddressBar
        tabs={tabs}
        target={target}
        onAct={act}
        connected={connected}
        quality={quality}
        onQualityChange={changeQuality}
        levelName={levelName}
        latency={latency}
        bw={bw}
        fps={fps}
        recording={recording}
        recordingElapsedMs={recordingElapsedMs}
      />
      <BrowserMirrorStyles />
      <div
        ref={stageRef}
        role="application"
        aria-label="浏览器镜像画面（可点击、输入接管）"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 舞台需要捕获键盘输入转发给远端浏览器
        tabIndex={0}
        onKeyDown={onKey}
        onWheel={onWheel}
        style={{
          flex: 1,
          minHeight: 0,
          background: "#000",
          overflow: "hidden",
          position: "relative",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          outline: "none",
          touchAction: "none",
        }}
      >
        <img
          ref={imgRef}
          draggable={false}
          alt="浏览器镜像画面"
          onMouseDown={onMouse("down")}
          onMouseUp={onMouse("up")}
          onMouseMove={onMove}
          style={{
            position: "absolute",
            left: "50%",
            top: "50%",
            width: Math.min(stage.w, (stage.h * vp.w) / vp.h),
            height: Math.min(stage.h, (stage.w * vp.h) / vp.w),
            objectFit: "contain",
            transform: "translate(-50%, -50%)",
            // 还没收到过第一帧时 src 是空的，裸 <img> 会露出浏览器自己的"图片裂开"占位图标
            // （光有 alt 文字撑不住）；先藏起来，只让下面的加载态展示，第一帧一到就正常显形。
            visibility: hasFrame ? "visible" : "hidden",
          }}
        />
        {!hasFrame && !browserDormant && !pollStopped ? <ConnectingOverlay /> : null}
        {browserDormant ? (
          <DormantOverlay
            wakeError={wakeError}
            wakePending={wakePending}
            onWake={() => {
              void wakeBrowser()
            }}
          />
        ) : null}
        <ImeProxy inputRef={imeRef} composingRef={composingRef} position={imePos} onFlush={flushIme} />
        {ripples.map((p) => (
          <span key={p.id} className="bv-ripple" style={{ left: p.x, top: p.y }} />
        ))}
        {!browserDormant && !connected && healthMsg && (
          <HealthOverlay
            healthMsg={healthMsg}
            wakeError={wakeError}
            pollStopped={pollStopped}
            wakePending={wakePending}
            onWake={() => {
              void wakeBrowser()
            }}
          />
        )}
        <TakeoverFab active={followPaused} onTakeover={requestTakeover} onRelease={resumeFollow} />
        <TakeoverConfirmDialog
          open={confirmTakeoverOpen}
          onOpenChange={setConfirmTakeoverOpen}
          onConfirm={pauseFollow}
        />
      </div>
    </div>
  )
}
