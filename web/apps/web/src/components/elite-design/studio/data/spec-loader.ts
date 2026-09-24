// 专业设计工作台的 spec 加载调度（与 React 无关，方便单测）。
//
// 由事件驱动而不是轮询：打开会话时加载一次，此后只在工作区 product-spec/ 下的文件
// 变化（服务端 workspace watcher 推 workspace:files_changed）或流式结束时再加载。
// 完成态会话因此不再定时全量重拉 spec.json 与每屏 HTML（issue #2151 的 CPU 问题）。
//
// 保留的不变量：
//   1. 串行：同一时刻只有一个在途加载；加载中又被触发就在结束后补跑一次（多次触发合并）。
//      loadSpecFromSession 要拉 spec.json + 每屏 HTML + 引用的资源，重叠的加载会乱序落地，
//      把更旧的内容渲染上去。
//   2. 每轮有超时并中止：BladeClient 请求本身不设超时，挂起的请求会让后续触发永远排不上。
//   3. 内容真的变了才交给渲染：瞬时失败（返回 null）不覆盖最近一次成功的基线；
//      内容不变不重建对象，正在播放的演示不会被打回第 0 步。
//   4. 还没拿到过完整结果时，失败（或尚无 spec）、以及部分文件没拉到的残缺结果，按
//      retryDelaysMs 有限次重试：已完成的历史会话之后可能再也没有文件事件，首次加载瞬时
//      失败不能一直停在「原型尚未生成」或缺屏的状态。残缺结果照常先渲染。

export interface SpecLoaderOptions<T> {
  load: (signal: AbortSignal) => Promise<T | null>
  onChange: (spec: T) => void
  timeoutMs: number
  /** 还没拿到过完整结果时的重试间隔，用完即停；拿到一次完整结果后不再重试。 */
  retryDelaysMs?: readonly number[]
  /** 结果是否完整（例如每屏的 HTML 都拉到了）；不传则非 null 即完整。 */
  isComplete?: (spec: T) => boolean
}

export interface SpecLoader {
  /** 立即加载（在途时合并为结束后补跑一次）。 */
  run: () => void
  dispose: () => void
}

export function createSpecLoader<T>({
  load,
  onChange,
  timeoutMs,
  retryDelaysMs = [],
  isComplete = () => true,
}: SpecLoaderOptions<T>): SpecLoader {
  let disposed = false
  let running = false
  let rerun = false
  let lastJson = ""
  let controller: AbortController | null = null
  let hadComplete = false
  let retriesUsed = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const scheduleRetry = () => {
    if (hadComplete || retryTimer !== undefined || retriesUsed >= retryDelaysMs.length) return
    const delay = retryDelaysMs[retriesUsed]
    retriesUsed += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      run()
    }, delay)
  }

  const loop = async () => {
    running = true
    try {
      do {
        rerun = false
        const ac = new AbortController()
        controller = ac
        const timer = setTimeout(() => ac.abort(), timeoutMs)
        const next = await load(ac.signal)
          .catch(() => null)
          .finally(() => clearTimeout(timer))
        controller = null
        if (disposed) return
        if (next === null) {
          if (!rerun) scheduleRetry()
          continue
        }
        if (isComplete(next)) {
          hadComplete = true
          // 事件先一步拿到完整结果：已排上的重试不必再跑。
          clearTimeout(retryTimer)
          retryTimer = undefined
        } else if (!rerun) scheduleRetry()
        const json = JSON.stringify(next)
        if (json === lastJson) continue
        lastJson = json
        onChange(next)
      } while (rerun && !disposed)
    } finally {
      running = false
    }
  }

  function run() {
    if (disposed) return
    if (running) {
      rerun = true
      return
    }
    void loop()
  }

  return {
    run,
    dispose: () => {
      disposed = true
      clearTimeout(retryTimer)
      controller?.abort()
    },
  }
}

/** 工作区文件变更是否可能影响原型：没带路径（整体变更）或路径在 product-spec/ 下。 */
export function isSpecFileChange(filePath: string | undefined): boolean {
  if (!filePath) return true
  const normalized = filePath.replace(/\\/g, "/")
  return normalized.startsWith("product-spec/") || normalized.includes("/product-spec/")
}
