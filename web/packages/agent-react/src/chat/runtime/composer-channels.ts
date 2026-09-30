import { normalizeTopicAssetRefs, type TopicAssetRef } from "@blade-hq/agent-client"
/**
 * 输入框与界面其它部分之间的通道（按会话）：待发送的上下文、追加到输入框的文字、代发请求、
 * 下一条消息的模型草稿、回退后的草稿。卡片、预览、方案页面往里放，输入框（轻输入与富输入）
 * 取走——内置 Web、插件与 SDK 用同一份。
 */
import { useSyncExternalStore } from "react"

export interface PendingContextSignal {
  id: string
  label: string
  content: string
  imageUrl?: string
}

export interface DraftAppendSignal {
  id: string
  text: string
  separate?: boolean
}

export interface SendRequestSignal {
  id: string
}

export interface ComposerChannelsState {
  topicAssetReferences: Record<string, TopicAssetRef[]>
  pendingContexts: Record<string, PendingContextSignal[]>
  draftAppends: Record<string, DraftAppendSignal[]>
  sendRequests: Record<string, SendRequestSignal[]>
  modelDrafts: Record<string, string>
  rewindDrafts: Record<string, string>
}

function buildSignalId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `bridge-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

let state: ComposerChannelsState = {
  topicAssetReferences: {},
  pendingContexts: {},
  draftAppends: {},
  sendRequests: {},
  modelDrafts: {},
  rewindDrafts: {},
}
const listeners = new Set<() => void>()

function setState(update: (current: ComposerChannelsState) => ComposerChannelsState) {
  const next = update(state)
  if (next === state) return
  state = next
  for (const listener of [...listeners]) listener()
}

function consume<K extends "pendingContexts" | "draftAppends" | "sendRequests" | "topicAssetReferences">(key: K, sessionId: string) {
  const signals = state[key][sessionId] ?? []
  if (signals.length === 0) return [] as unknown as ComposerChannelsState[K][string]
  setState((current) => ({ ...current, [key]: withoutKey<unknown>(current[key], sessionId) }))
  return signals as ComposerChannelsState[K][string]
}

export const composerChannels = {
  getState: () => state,
  addTopicAssetReference(sessionId: string, ref: TopicAssetRef) {
    setState((current) => ({ ...current, topicAssetReferences: { ...current.topicAssetReferences, [sessionId]: normalizeTopicAssetRefs([...(current.topicAssetReferences[sessionId] ?? []), ref]) } }))
  },
  consumeTopicAssetReferences: (sessionId: string) => consume("topicAssetReferences", sessionId),
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },

  addPendingContext(sessionId: string, context: Omit<PendingContextSignal, "id">) {
    setState((current) => ({
      ...current,
      pendingContexts: {
        ...current.pendingContexts,
        [sessionId]: [
          ...(current.pendingContexts[sessionId] ?? []),
          { id: buildSignalId(), label: context.label, content: context.content, imageUrl: context.imageUrl },
        ],
      },
    }))
  },
  removePendingContext(sessionId: string, contextId: string) {
    setState((current) => {
      const contexts = current.pendingContexts[sessionId]
      if (!contexts?.length) return current
      const next = contexts.filter((context) => context.id !== contextId)
      if (next.length === contexts.length) return current
      return {
        ...current,
        pendingContexts:
          next.length > 0
            ? { ...current.pendingContexts, [sessionId]: next }
            : withoutKey(current.pendingContexts, sessionId),
      }
    })
  },
  consumePendingContexts: (sessionId: string) => consume("pendingContexts", sessionId),
  clearPendingContexts(sessionId: string) {
    setState((current) => ({ ...current, pendingContexts: withoutKey(current.pendingContexts, sessionId) }))
  },

  addDraftAppend(sessionId: string, text: string, separate?: boolean) {
    setState((current) => ({
      ...current,
      draftAppends: {
        ...current.draftAppends,
        [sessionId]: [...(current.draftAppends[sessionId] ?? []), { id: buildSignalId(), text, separate }],
      },
    }))
  },
  consumeDraftAppends: (sessionId: string) => consume("draftAppends", sessionId),
  clearDraftAppends(sessionId: string) {
    setState((current) => ({ ...current, draftAppends: withoutKey(current.draftAppends, sessionId) }))
  },

  addSendRequest(sessionId: string) {
    setState((current) => ({
      ...current,
      sendRequests: {
        ...current.sendRequests,
        [sessionId]: [...(current.sendRequests[sessionId] ?? []), { id: buildSignalId() }],
      },
    }))
  },
  consumeSendRequests: (sessionId: string) => consume("sendRequests", sessionId),
  clearSendRequests(sessionId: string) {
    setState((current) => ({ ...current, sendRequests: withoutKey(current.sendRequests, sessionId) }))
  },

  setModelDraft(sessionId: string, model: string) {
    setState((current) =>
      current.modelDrafts[sessionId] === model
        ? current
        : { ...current, modelDrafts: { ...current.modelDrafts, [sessionId]: model } },
    )
  },
  clearModelDraft(sessionId: string) {
    setState((current) => ({ ...current, modelDrafts: withoutKey(current.modelDrafts, sessionId) }))
  },

  /** 回退到某一步后，把那一步的用户原话放回输入框（null 清除）。 */
  setRewindDraft(sessionId: string, text: string | null) {
    setState((current) =>
      text === null
        ? { ...current, rewindDrafts: withoutKey(current.rewindDrafts, sessionId) }
        : { ...current, rewindDrafts: { ...current.rewindDrafts, [sessionId]: text } },
    )
  },

  /** 会话被关闭 / 删除：清掉它还没被取走的信号。 */
  clearSession(sessionId: string) {
    setState((current) => ({
      ...current,
      topicAssetReferences: withoutKey(current.topicAssetReferences, sessionId),
      pendingContexts: withoutKey(current.pendingContexts, sessionId),
      draftAppends: withoutKey(current.draftAppends, sessionId),
      sendRequests: withoutKey(current.sendRequests, sessionId),
    }))
  },

  /** 换身份：清空全部通道。 */
  reset() {
    setState(() => ({ topicAssetReferences: {}, pendingContexts: {}, draftAppends: {}, sendRequests: {}, modelDrafts: {}, rewindDrafts: {} }))
  },
}

export type ComposerChannels = typeof composerChannels

/** 读通道里的一小块状态；selector 应返回状态里的原值（引用稳定）。 */
export function useComposerChannels<T>(selector: (state: ComposerChannelsState) => T): T {
  return useSyncExternalStore(
    composerChannels.subscribe,
    () => selector(state),
    () => selector(state),
  )
}
