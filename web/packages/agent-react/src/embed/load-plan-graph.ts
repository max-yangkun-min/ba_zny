import type { createPlanGraph as planGraphFactory } from "../chat/plan/PlanGraph"

declare const __BLADE_PLAN_GRAPH_FILENAME__: string

const source = document.currentScript as HTMLScriptElement | null
const graphUrl = new URL(__BLADE_PLAN_GRAPH_FILENAME__, source?.src || document.baseURI)

export function createPlanGraph(React: typeof import("react")): Promise<ReturnType<typeof planGraphFactory>> {
  return new Promise((resolve, reject) => {
    const script: HTMLScriptElement & { createPlanGraph?: typeof planGraphFactory } = document.createElement("script")
    script.src = graphUrl.href
    if (source?.nonce) script.nonce = source.nonce
    script.onload = () => {
      const factory = script.createPlanGraph
      script.remove()
      if (factory) resolve(factory(React))
      else reject(new Error("无法加载计划视图"))
    }
    script.onerror = () => {
      script.remove()
      reject(new Error("无法加载计划视图"))
    }
    document.head.appendChild(script)
  })
}
