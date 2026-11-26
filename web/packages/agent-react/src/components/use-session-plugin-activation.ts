import { isLocalConnectorName } from "@blade-hq/agent-client/internal"
import type {
  BladeClient,
  PluginCatalogEntry,
  SessionPlugin,
  SessionPluginActivation,
  SessionPluginConfigState,
} from "@blade-hq/agent-client/internal"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { ConfiguringPlugin } from "./PluginConnectorList"
import {
  mergeConnectorItems,
  type PluginConnectorItem,
} from "./plugin-connector"

export interface UseSessionPluginActivationResult {
  catalog: PluginCatalogEntry[] | null
  catalogScope: number
  items: PluginConnectorItem[]
  loading: boolean
  /** 插件列表本身读不到（Hub 不可用等），已有选择仍然可取消。 */
  listError: boolean
  /** 某次启用/停用/准备失败了。 */
  mutationError: boolean
  /** 正在为哪些插件提交意图；对应的开关在转圈，但仍然可点（点是取消）。 */
  inFlight: Record<string, true>
  busy: boolean
  configuring: ConfiguringPlugin | null
  reload: () => void
  toggle: (item: PluginConnectorItem, next: boolean) => void
  retry: (item: PluginConnectorItem) => void
  editConfig: (item: PluginConnectorItem) => void
  onConfigSaved: (state: SessionPluginConfigState) => void
  onConfigClose: () => void
}

/**
 * 会话内插件启用的唯一实现。
 *
 * 顺序是「先准备配置，再提交 activation」：缺配置时开关不落到已启用、立刻弹表单，
 * 保存成功才提交；取消、校验失败、配置读取失败都不提交。绝不先持久化 active=true
 * 再靠补偿关掉——那样用户下次刷新会看到一个从没被成功打开的插件。
 *
 * 停用仍然直接提交：在服务端它只是取消一条数据库选择，不准备包、不连 MCP。但如果
 * 这次「启用」只是还在准备、压根没提交过 activation，取消就只是放弃本地意图。
 *
 * 所有异步响应都按 (lifetime, mutation) 校验：迟到的准备或激活结果不会把已经取消 /
 * 已经切走会话的插件重新打开；反过来，旧响应发现服务端落库顺序与用户最新意图不同时，
 * 会重新提交最新意图。
 */
export function useSessionPluginActivation({
  client,
  sessionId,
  onChange,
}: {
  client: BladeClient
  sessionId: string
  onChange?: (plugin: SessionPluginActivation) => void
}): UseSessionPluginActivationResult {
  const [plugins, setPlugins] = useState<SessionPlugin[]>([])
  const subscribe = useCallback((listener: () => void) => client.plugins.subscribeCatalog(listener), [client])
  const catalog = useSyncExternalStore(subscribe, () => client.plugins.getCatalogSnapshot()) ?? null
  const catalogScope = useSyncExternalStore(subscribe, () => client.plugins.getCatalogScope())
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState(false)
  const [mutationError, setMutationError] = useState(false)
  const [inFlight, setInFlight] = useState<Record<string, true>>({})
  const [configuring, setConfiguring] = useState<ConfiguringPlugin | null>(null)
  const alive = useRef(true)
  const generation = useRef(0)
  const mutationGenerations = useRef(new Map<string, number>())
  const desiredActivations = useRef(new Map<string, boolean>())
  const pendingMutations = useRef(new Map<string, number>())
  const submittedActivations = useRef(new Set<string>())
  const serverActive = useRef(new Set<string>())
  const lifetime = useRef(0)
  const request = useRef<AbortController | null>(null)
  const [desiredVersion, setDesiredVersion] = useState(0)

  const setDesired = useCallback((name: string, value: boolean | null) => {
    if (value === null) {
      if (!desiredActivations.current.delete(name)) return
    } else {
      if (desiredActivations.current.get(name) === value) return
      desiredActivations.current.set(name, value)
    }
    setDesiredVersion((version) => version + 1)
  }, [])

  const items = useMemo(() => {
    void desiredVersion
    const merged = mergeConnectorItems(plugins, catalog)
    return merged.map((item) => {
      if (configuring?.name === item.name && configuring.pendingActivation) {
        return { ...item, active: false }
      }
      const desired = desiredActivations.current.get(item.name)
      return desired === undefined ? item : { ...item, active: desired }
    })
  }, [catalog, configuring, desiredVersion, plugins])

  const markInFlight = useCallback((name: string, on: boolean) => {
    setInFlight((current) => {
      if (on) return current[name] ? current : { ...current, [name]: true }
      if (!current[name]) return current
      const { [name]: removed, ...rest } = current
      void removed
      return rest
    })
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: A different client starts a new ownership scope.
  useEffect(() => {
    alive.current = true
    setPlugins([])
    setLoading(false)
    setListError(false)
    setMutationError(false)
    setInFlight({})
    setConfiguring(null)
    desiredActivations.current.clear()
    mutationGenerations.current.clear()
    pendingMutations.current.clear()
    submittedActivations.current.clear()
    return () => {
      alive.current = false
      lifetime.current++
      generation.current++
      request.current?.abort()
    }
  }, [client, catalogScope])

  const load = useCallback(async () => {
    if (!alive.current) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const current = ++generation.current
    setLoading(true)
    setListError(false)
    try {
      const result = await client.sessions.listSessionPlugins(sessionId, { signal: controller.signal })
      const withConfig = await Promise.all(
        result.plugins.map(async (item) => {
          if (isLocalConnectorName(item.name) || item.config !== undefined && item.config !== "unchecked") return item
          try {
            const { config } = await client.sessions.getSessionPluginConfig(sessionId, item.name, {
              signal: controller.signal,
            })
            return { ...item, config: config.state }
          } catch {
            return item
          }
        }),
      )
      if (alive.current && current === generation.current) {
        serverActive.current = new Set(withConfig.filter((item) => item.active).map((item) => item.name))
        setPlugins(withConfig.map((item) => {
          const desired = desiredActivations.current.get(item.name)
          return desired === undefined ? item : { ...item, active: desired }
        }))
      }
    } catch {
      if (alive.current && current === generation.current && !controller.signal.aborted) setListError(true)
    } finally {
      if (alive.current && current === generation.current) setLoading(false)
    }
  }, [client, sessionId])

  const loadCatalog = useCallback(async () => {
    try {
      await client.plugins.catalog()
    } catch {
    }
  }, [client])

  const reload = useCallback(() => {
    if (catalogScope !== client.plugins.getCatalogScope()) return
    void load()
    void loadCatalog()
  }, [client, catalogScope, load, loadCatalog])

  const abandon = useCallback((name: string) => {
    setDesired(name, null)
    pendingMutations.current.delete(name)
    mutationGenerations.current.set(name, (mutationGenerations.current.get(name) ?? 0) + 1)
    markInFlight(name, false)
    void load()
  }, [load, markInFlight, setDesired])

  const finish = useCallback((name: string, mutation: number) => {
    pendingMutations.current.delete(name)
    setDesired(name, null)
    if (mutation === mutationGenerations.current.get(name)) markInFlight(name, false)
  }, [markInFlight, setDesired])

  const commitActivation = useCallback(
    async (name: string, active: boolean, mutation: number, startedAt: number) => {
      submittedActivations.current.add(name)
      try {
        const { plugin } = await client.sessions.setSessionPluginActivation(sessionId, name, active)
        if (!alive.current || startedAt !== lifetime.current) return
        if (mutation !== mutationGenerations.current.get(name)) {
          const desired = desiredActivations.current.get(name)
          if (desired !== undefined && desired !== plugin.active) {
            const next = (mutationGenerations.current.get(name) ?? 0) + 1
            mutationGenerations.current.set(name, next)
            pendingMutations.current.set(name, next)
            markInFlight(name, true)
            await commitActivation(name, desired, next, startedAt)
          }
          return
        }
        if (active) serverActive.current.add(name)
        else serverActive.current.delete(name)
        finish(name, mutation)
        setPlugins((current) => current.map((item) => item.name === plugin.name ? { ...item, ...plugin } : item))
        onChange?.(plugin)
        if (plugin.active && plugin.status === "required") {
          setConfiguring({ name: plugin.name, pendingActivation: true })
        }
        await load()
      } catch {
        if (alive.current && startedAt === lifetime.current && mutation === mutationGenerations.current.get(name)) {
          pendingMutations.current.delete(name)
          submittedActivations.current.delete(name)
          setDesired(name, null)
          markInFlight(name, false)
          setMutationError(true)
          void load()
        }
      }
    },
    [client, finish, load, markInFlight, onChange, sessionId, setDesired],
  )

  const enable = useCallback(async (name: string) => {
    if (!alive.current) return
    const startedAt = lifetime.current
    const mutation = (mutationGenerations.current.get(name) ?? 0) + 1
    mutationGenerations.current.set(name, mutation)
    pendingMutations.current.set(name, mutation)
    setDesired(name, true)
    setMutationError(false)
    markInFlight(name, true)
    request.current?.abort()
    generation.current++
    setLoading(false)
    let state: SessionPluginConfigState
    try {
      const result = await client.sessions.prepareSessionPluginConfig(sessionId, name)
      if (!alive.current || startedAt !== lifetime.current || mutation !== mutationGenerations.current.get(name)) return
      state = result.config
    } catch {
      if (!alive.current || startedAt !== lifetime.current || mutation !== mutationGenerations.current.get(name)) return
      abandon(name)
      setMutationError(true)
      return
    }
    if (state.state === "required") {
      pendingMutations.current.delete(name)
      markInFlight(name, false)
      setConfiguring({ name, pendingActivation: true })
      return
    }
    if (state.state !== "configured" && state.state !== "not_required") {
      abandon(name)
      setMutationError(true)
      return
    }
    setPlugins((current) => current.map((item) => item.name === name ? { ...item, config: state.state } : item))
    await commitActivation(name, true, mutation, startedAt)
  }, [abandon, client, commitActivation, markInFlight, sessionId, setDesired])

  const disable = useCallback((name: string) => {
    const startedAt = lifetime.current
    request.current?.abort()
    generation.current++
    setLoading(false)
    if (!submittedActivations.current.has(name) && !serverActive.current.has(name)) {
      abandon(name)
      return
    }
    const mutation = (mutationGenerations.current.get(name) ?? 0) + 1
    mutationGenerations.current.set(name, mutation)
    pendingMutations.current.set(name, mutation)
    setDesired(name, false)
    setMutationError(false)
    markInFlight(name, true)
    void commitActivation(name, false, mutation, startedAt)
  }, [abandon, commitActivation, markInFlight, setDesired])

  const toggle = useCallback((item: PluginConnectorItem, next: boolean) => {
    if (next) void enable(item.name)
    else disable(item.name)
  }, [disable, enable])

  const retry = useCallback((item: PluginConnectorItem) => {
    void enable(item.name)
  }, [enable])

  const editConfig = useCallback((item: PluginConnectorItem) => {
    setConfiguring({ name: item.name, pendingActivation: false })
  }, [])

  const onConfigSaved = useCallback((state: SessionPluginConfigState) => {
    const target = configuring
    if (!target) return
    setConfiguring(null)
    void loadCatalog()
    setPlugins((current) => current.map((item) => item.name === target.name ? { ...item, config: state.state } : item))
    if (!target.pendingActivation || state.state !== "configured") {
      void load()
      return
    }
    const startedAt = lifetime.current
    const mutation = (mutationGenerations.current.get(target.name) ?? 0) + 1
    mutationGenerations.current.set(target.name, mutation)
    pendingMutations.current.set(target.name, mutation)
    setDesired(target.name, true)
    markInFlight(target.name, true)
    void commitActivation(target.name, true, mutation, startedAt)
  }, [commitActivation, configuring, load, loadCatalog, markInFlight, setDesired])

  const onConfigClose = useCallback(() => {
    const target = configuring
    if (!target) return
    setConfiguring(null)
    if (target.pendingActivation) abandon(target.name)
    else void load()
  }, [abandon, configuring, load])

  return {
    catalog, catalogScope, items,
    loading,
    listError,
    mutationError,
    inFlight,
    busy: Object.keys(inFlight).length > 0,
    configuring,
    reload,
    toggle,
    retry,
    editConfig,
    onConfigSaved,
    onConfigClose,
  }
}
