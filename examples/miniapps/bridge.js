(() => {
  let sequence = 0
  const pending = new Map()
  const subscribers = new Map()
  let ready
  const connected = new Promise((resolve) => { ready = resolve })

  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || !data) return
    if (data.type === "blade:pack:ready") ready()
    if (data.type === "blade:pack:response") {
      const request = pending.get(data.id)
      if (!request) return
      pending.delete(data.id)
      if (data.error) request.reject(new Error(data.error))
      else request.resolve(data.result)
    }
    for (const listener of subscribers.get(data.type) ?? []) listener(data)
  })

  async function call(method, params = {}) {
    await connected
    const id = String(++sequence)
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      window.parent.postMessage({ type: "blade:pack:request", id, method, params }, "*")
    })
  }

  function on(type, listener) {
    if (!subscribers.has(type)) subscribers.set(type, new Set())
    subscribers.get(type).add(listener)
    return () => subscribers.get(type)?.delete(listener)
  }

  async function get(path, query) {
    const { status, data } = await call("api.request", { method: "GET", path, query })
    if (status < 200 || status >= 300) throw new Error(data?.detail || `请求失败（HTTP ${status}）`)
    return data
  }

  window.pack = { call, get, on }
})()
