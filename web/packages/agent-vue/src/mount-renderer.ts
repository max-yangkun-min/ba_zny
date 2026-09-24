import type { MountRendererObject } from "@blade-hq/agent-client"
import { type App, type Component, createApp, h, shallowRef } from "vue"

export interface DefineMountRendererOptions<T> {
  /** 返回 false 的区块走 SDK 默认渲染；不写等于接管这一类区块的全部实例。 */
  match?: (data: T) => boolean
  /** 挂载前配置这个小应用（安装插件、provide 等），每个区块实例各调用一次。 */
  setup?: (app: App) => void
}

/**
 * 把 Vue 组件包装成挂载式渲染器，交给 `<BladeChat :renderers>` 或 `<blade-chat>` 的
 * `renderers` 属性。组件收到一个 `data` prop（这个区块的数据）；数据变化时原地更新，
 * 组件状态不会丢。挂载节点在 `<blade-chat>` 的 light DOM 里，页面样式（含 scoped 样式）
 * 直接生效。
 */
export function defineMountRenderer<T>(
  component: Component,
  options: DefineMountRendererOptions<T> = {},
): MountRendererObject<T> {
  return {
    match: options.match,
    mount(target, data) {
      const current = shallowRef(data)
      const app = createApp({ render: () => h(component, { data: current.value }) })
      options.setup?.(app)
      app.mount(target)
      return {
        update(next) {
          current.value = next
        },
        destroy() {
          app.unmount()
        },
      }
    },
  }
}
