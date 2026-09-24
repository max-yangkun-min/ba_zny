import { useEffect, useState } from "react"
import { useBladeHost } from "../context"
import type { HostCatalogItem } from "../host"

export type HostCatalogKind = "skills" | "knowledgeBases"

export interface HostCatalogState {
  items: HostCatalogItem[]
  loading: boolean
  error: Error | null
}

const LOADERS = {
  skills: "listSkills",
  knowledgeBases: "listKnowledgeBases",
} as const

/**
 * 读取宿主提供的可提及清单（技能、知识库）。宿主没提供对应动作时返回 `null`，
 * 输入框据此不显示这一类提及菜单——「缺失的能力隐藏控件」。
 *
 * `enabled` 为 false 时不发请求（菜单没打开时不必加载）。
 */
export function useHostCatalog(
  kind: HostCatalogKind,
  options: { sessionId?: string; enabled?: boolean } = {},
): HostCatalogState | null {
  const host = useBladeHost()
  const method = LOADERS[kind]
  const supported = typeof host[method] === "function"
  const enabled = options.enabled ?? true
  const sessionId = options.sessionId
  const [state, setState] = useState<HostCatalogState>({ items: [], loading: false, error: null })

  // 与宿主（外部数据源）同步：清单随会话变化，过期的结果不写回
  useEffect(() => {
    const load = host[method]
    if (!load || !enabled) return
    let cancelled = false
    setState((current) => ({ ...current, loading: true, error: null }))
    load.call(host, { sessionId }).then(
      (items) => {
        if (!cancelled) setState({ items, loading: false, error: null })
      },
      (error: unknown) => {
        if (!cancelled) {
          setState({ items: [], loading: false, error: error instanceof Error ? error : new Error(String(error)) })
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [host, method, enabled, sessionId])

  return supported ? state : null
}
