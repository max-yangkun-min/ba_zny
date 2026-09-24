# @blade-hq/agent-vue

Blade Agent 的 Vue 3 绑定：`<BladeChat>` 聊天组件、`useAgentSession` 组合式函数，以及把 Vue 组件包装成区块渲染器的 `defineMountRenderer`。不依赖 React。

```bash
pnpm add @blade-hq/agent-client @blade-hq/agent-vue
```

聊天界面本身由后端托管的 `/sdk/blade-agent.js`（`<blade-chat>` 自定义元素）提供，`<BladeChat>` 负责按 `baseUrl` 懒加载它，所以界面版本永远和后端一致。

## BladeChat

```vue
<script setup lang="ts">
import type { AgentSession } from "@blade-hq/agent-client"
import { BladeChat, type BladeChatInstance } from "@blade-hq/agent-vue"
import { ref } from "vue"

const chat = ref<BladeChatInstance | null>(null)
const sessionId = ref<string>()

async function onReady(session: AgentSession) {
  session.onCommand("map.highlight", (payload) => highlight(payload))
}
</script>

<template>
  <BladeChat
    ref="chat"
    base-url="https://blade.example.com"
    :session-id="sessionId"
    theme="light"
    style="height: 640px"
    @session-created="(id) => (sessionId = id)"
    @session-ready="onReady"
  />
</template>
```

- props：`baseUrl`（必填）、`sessionId`、`model`、`theme`、`renderers`、`scriptUrl`（默认 `<baseUrl>/sdk/blade-agent.js`），与 `<blade-chat>` 的属性一一对应。
- emits：`session-ready`（会话对象）、`session-created`（自动新建的会话 id）、`error`（脚本加载失败）。
- 组件实例暴露 `getChat()`：等待连接就绪后返回 `AgentSession`，与 `BladeAgent.getChat(el)` 相同。模板 ref 用 `BladeChatInstance` 标注类型。
- 不需要在 Vite 里把 `blade-chat` 声明为自定义元素：组件用渲染函数创建它。

脚本加载也可以单独用：`loadBladeAgent(bladeAgentScriptUrl(baseUrl))` 返回 `BladeAgentGlobal`（整个页面只加载一份：`blade-chat` 只能注册一次，多个后端由各元素的 `base-url` 区分）。

## useAgentSession

订阅会话状态快照，驱动 Vue 响应式更新；入参可以是会话、ref 或 getter，会话换了自动换订阅，所在作用域销毁时自动取消订阅。

```ts
import { useAgentSession } from "@blade-hq/agent-vue"

const session = shallowRef<AgentSession | null>(null)
const state = useAgentSession(session) // ShallowRef<SessionState | null>

// 模板里：state?.isStreaming、state?.messages.length、state?.connection
```

## defineMountRenderer

用自己的 Vue 组件替换工具卡片、用户消息或助手正文。组件收到 `data` prop（这个区块的数据）；数据变化时原地更新，组件状态不丢。挂载节点在 `<blade-chat>` 元素自己的子节点里，页面样式（包括 scoped 样式）直接生效。

```ts
import type { ToolCallInfo } from "@blade-hq/agent-client"
import { defineMountRenderer } from "@blade-hq/agent-vue"
import ChartToolCard from "./ChartToolCard.vue"

const renderers = {
  toolCall: defineMountRenderer<{ toolCall: ToolCallInfo }>(ChartToolCard, {
    match: ({ toolCall }) => toolCall.name === "draw_chart", // 其余工具卡照旧
    setup: (app) => app.use(i18n),                            // 可选：给这个小应用装插件
  }),
}
```

```vue
<BladeChat base-url="..." :renderers="renderers" />
```

可定制的区块与数据形状见 agent-client 的 `BladeChatMountRenderers`；选项类型见 `DefineMountRendererOptions`。
