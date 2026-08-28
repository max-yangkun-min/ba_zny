import type { BladeClient } from "@blade-hq/agent-client"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useOptionalBladeClient } from "../context"
import { cn } from "../lib/utils"

interface SaveState {
  saving: boolean
  listeners: Set<() => void>
}

const saveStates = new WeakMap<BladeClient, Map<string, SaveState>>()

function getSaveState(client: BladeClient, sessionId: string): SaveState {
  let clientStates = saveStates.get(client)
  if (!clientStates) {
    clientStates = new Map()
    saveStates.set(client, clientStates)
  }
  let state = clientStates.get(sessionId)
  if (!state) {
    state = { saving: false, listeners: new Set() }
    clientStates.set(sessionId, state)
  }
  return state
}

function notify(state: SaveState) {
  for (const listener of state.listeners) listener()
}

function cleanupSaveState(client: BladeClient, sessionId: string, state: SaveState) {
  if (state.saving || state.listeners.size > 0) return
  const clientStates = saveStates.get(client)
  if (clientStates?.get(sessionId) === state) clientStates.delete(sessionId)
}

export interface SessionMemoryToggleProps {
  sessionId: string
  enabled: boolean
  /** 不在 BladeProvider 内使用时显式传入，与宿主现有 BladeClient 复用连接和鉴权。 */
  client?: BladeClient
  disabled?: boolean
  label?: string
  className?: string
  labelClassName?: string
  inputClassName?: string
  onSaved?: (sessionId: string, enabled: boolean) => void
  onError?: (error: unknown) => void
}

/**
 * 当前会话记忆开关。同一 client + sessionId 的所有实例共享保存锁，避免多个聊天入口
 * 或会话切换时发出乱序更新；服务端成功后才通过 onSaved 交还权威值。
 */
export function SessionMemoryToggle({
  sessionId,
  enabled,
  client: clientProp,
  disabled = false,
  label = "当前会话使用记忆",
  className,
  labelClassName,
  inputClassName,
  onSaved,
  onError,
}: SessionMemoryToggleProps) {
  const contextClient = useOptionalBladeClient()
  const client = clientProp ?? contextClient
  if (!client) {
    throw new Error("SessionMemoryToggle 必须在 <BladeProvider> 内使用或显式传入 client")
  }

  const saveState = getSaveState(client, sessionId)
  const subscribe = useCallback(
    (listener: () => void) => {
      saveState.listeners.add(listener)
      return () => {
        saveState.listeners.delete(listener)
        cleanupSaveState(client, sessionId, saveState)
      }
    },
    [client, saveState, sessionId],
  )
  const getSaving = useCallback(() => saveState.saving, [saveState])
  const saving = useSyncExternalStore(
    subscribe,
    getSaving,
    getSaving,
  )
  const [draftEnabled, setDraftEnabled] = useState(enabled)
  const activeSessionIdRef = useRef(sessionId)
  activeSessionIdRef.current = sessionId

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new session must discard this component instance's optimistic value even when both sessions share the same enabled prop
  useEffect(() => {
    setDraftEnabled(enabled)
  }, [enabled, sessionId])

  const update = useCallback(
    (nextEnabled: boolean) => {
      const currentSaveState = getSaveState(client, sessionId)
      if (currentSaveState.saving) return
      currentSaveState.saving = true
      notify(currentSaveState)
      setDraftEnabled(nextEnabled)

      void client.sessions.updateSessionMemory(sessionId, nextEnabled).then(
        (updated) => {
          if (activeSessionIdRef.current === sessionId) {
            setDraftEnabled(updated.memory_enabled)
          }
          onSaved?.(sessionId, updated.memory_enabled)
        },
        (error) => {
          if (activeSessionIdRef.current === sessionId) setDraftEnabled(enabled)
          onError?.(error)
        },
      ).finally(() => {
        currentSaveState.saving = false
        notify(currentSaveState)
        cleanupSaveState(client, sessionId, currentSaveState)
      })
    },
    [client, enabled, onError, onSaved, sessionId],
  )

  return (
    <label className={cn("flex items-center justify-between", className)}>
      <span className={labelClassName}>{label}</span>
      <input
        type="checkbox"
        checked={draftEnabled}
        onChange={(event) => update(event.target.checked)}
        disabled={disabled || saving}
        className={inputClassName}
      />
    </label>
  )
}
