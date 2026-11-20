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
import { useBrowserCapability } from "./use-browser-capability"

export {
  BROWSER_TAKEOVER_TAB_SWITCH_MESSAGE,
  isRetryableBrowserStreamError,
  isTerminalBrowserStreamError,
} from "./browser-mirror/browser-mirror-utils"

export function BrowserMirror({ sessionId, initialManual = false, onControlReady }: { sessionId: string; initialManual?: boolean; onControlReady?: (control: { release: () => Promise<void>; resume: () => void }) => void }) {
  // The right panel already refreshes policy while the run is streaming.
  const capability = useBrowserCapability(sessionId, true, false)
  if (capability.data?.enabled !== true) return null
  return <AvailableBrowserMirror sessionId={sessionId} initialManual={initialManual} onControlReady={onControlReady} />
}

function AvailableBrowserMirror({ sessionId, initialManual = false, onControlReady }: { sessionId: string; initialManual?: boolean; onControlReady?: (control: { release: () => Promise<void>; resume: () => void }) => void }) {
  const stageRef = useRef<HTMLDivElement>(null)
  const [stage, setStage] = useState({ w: 0, h: 0 })
  const { followPaused, followPausedRef, notifyManualControl, pauseFollow, stopFollow } =
    useManualControl(sessionId)
  // Login pages are explicitly opened for the user to enter credentials.
  // biome-ignore lint/correctness/useExhaustiveDependencies: start once per login panel, using its existing controller lifecycle
  useEffect(() => { if (initialManual) pauseFollow() }, [sessionId, initialManual])
  // The user explicitly hands control back before the connector verifies login.
  // biome-ignore lint/correctness/useExhaustiveDependencies: provide this panel's release function, not a new controller
  useEffect(() => { onControlReady?.({ release: () => stopFollow(), resume: () => pauseFollow() }) }, [sessionId, onControlReady])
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
  const [confirmTakeoverOpen, setConfirmTakeoverOpen] = useState(false)
  const requestTakeover = () => {
    if (isStreaming) {
      setConfirmTakeoverOpen(true)
      return
    }
    pauseFollow()
  }
  const releaseTakeoverForNewInstruction = () => {
    const d = dragRef.current
    if (d.active) {
      sendControl({ type: "mouse", sub: "up", x: d.x, y: d.y, button: "left", buttons: 0, modifiers: 0 })
      d.active = false
    }
    resumeFollow()
  }
  const wasStreamingRef = useRef(false)
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  // biome-ignore lint/correctness/useExhaustiveDependencies: releaseTakeoverForNewInstruction 闭包读最新 ref，仅按 isStreaming 触发
  useEffect(() => {
    if (isStreaming && !wasStreamingRef.current && followPausedRef.current) {
      releaseTakeoverForNewInstruction()
    }
    wasStreamingRef.current = isStreaming
  }, [isStreaming])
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
