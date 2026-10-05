import type {
  BladeClient,
  PluginCatalogEntry,
  SessionPlugin,
  SessionPluginActivation,
  SessionPluginConfigState,
} from "@blade-hq/agent-client/internal"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ConfiguringPlugin } from "./PluginConnectorList"
import {
  mergeConnectorItems,
  type PluginConnectorItem,
} from "./plugin-connector"

export interface UseSessionPluginActivationResult {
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
  const [catalog, setCatalog] = useState<PluginCatalogEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [listError, setListError] = useState(false)
  const [mutationError, setMutationError] = useState(false)
  const [inFlight, setInFlight] = useState<Record<string, true>>({})
  const [configuring, setConfiguring] = useState<ConfiguringPlugin | null>(null)
  const alive = useRef(true)
  const generation = useRef(0)
  const mutationGenerations = useRef(new Map<string, number>())
  /** 用户在这次生命周期里表达的意图：为 true 时开关立刻显示为待启用。 */
  const desiredActivations = useRef(new Map<string, boolean>())
  const pendingMutations = useRef(new Map<string, number>())
  /** 已经真的把 activation 提交到服务端的插件：取消时必须撤回，不能只本地放弃。 */
  const submittedActivations = useRef(new Set<string>())
  const serverActive = useRef(new Set<string>())
  const lifetime = useRef(0)
  const request = useRef<AbortController | null>(null)
  // 意图存在 ref 里（异步回调要读最新值），同时用它驱动一次渲染。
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
        // 缺少必填配置：服务端没有 active=true，开关就必须还是关的。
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
    setCatalog(null)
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
  }, [client])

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
      // 列表里的 config 通常只会是 `unchecked`——服务器不为了列表去读每个用户的配置文件。
      // 但行上要显示「配置已保存 / 还需要填写配置」和「更新」入口，靠 unchecked 判断不了，
      // 所以这里按插件各读一次真实状态。列表已经给出结论的（哪怕结论是 not_required）不覆盖；
      // 读不到就保持原样，不编造。
      const withConfig = await Promise.all(
        result.plugins.map(async (item) => {
          if (item.config !== undefined && item.config !== "unchecked") return item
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

  /** 账号级目录只补展示字段：它读不到也不影响启用与取消。 */
  const loadCatalog = useCallback(async () => {
    try {
      const { plugins: entries } = await client.plugins.catalog()
      if (alive.current) setCatalog(entries)
    } catch {
      // 目录不可用时退回会话行自己的图标，不打扰用户。
    }
  }, [client])

  const reload = useCallback(() => {
    void load()
    void loadCatalog()
  }, [load, loadCatalog])

  /** 放弃一次意图：既不提交、也不保留，界面回到服务端事实。 */
  const abandon = useCallback((name: string) => {
    setDesired(name, null)
    pendingMutations.current.delete(name)
    // 作废这次生命周期里的所有在飞请求：迟到的准备结果不能把插件打开。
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
      // 请求一旦发出，服务端就可能已经落库：此刻起「取消」必须再提交一次 false 撤回，
      // 不能只清掉本地意图。
      submittedActivations.current.add(name)
      try {
        const { plugin } = await client.sessions.setSessionPluginActivation(sessionId, name, active)
        if (!alive.current || startedAt !== lifetime.current) return
        if (mutation !== mutationGenerations.current.get(name)) {
          // 请求在服务端的落库顺序可以和响应顺序不同。旧响应发现最新意图还没落地时，
          // 重新提交最新意图，而不是让服务端停在一个用户从未选择的状态。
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
        // A following BH refresh may fail. Preserve the committed choice and
        // preparation result while retaining the last known installation fact.
        setPlugins((current) => current.map((item) => item.name === plugin.name ? { ...item, ...plugin } : item))
        onChange?.(plugin)
        if (plugin.active && plugin.status === "required") {
          // 服务端认为配置仍不完整：把表单摆出来，而不是假装它已经跑起来。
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
      // 包没准备好就没有启用意图：不要留下一个下次刷新会被重新提交的选择。
      abandon(name)
      setMutationError(true)
      return
    }
    if (state.state === "required") {
      // 保留启用意图，先让用户把必填项填完；此刻服务端没有 active=true。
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
      // 只是还在准备、而且服务端本来也没启用过：撤回本地意图就够了，不写服务端。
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
    // 保存成功且本来就想启用：此刻才提交 activation。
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
    // 取消配置就是放弃这次启用：插件保持关闭，不提交 activation。
    if (target.pendingActivation) abandon(target.name)
    else void load()
  }, [abandon, configuring, load])

  return {
    items,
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
