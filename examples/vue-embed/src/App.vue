<script setup lang="ts">
import { onMounted, ref } from "vue"

// blade-agent.js 由 index.html 的 <script> 引入，这里只声明全局对象的形状
declare global {
  interface Window {
    BladeAgent?: {
      getChat: (el: Element | null) => Promise<{
        sessionId: string
        onCommand: (action: string, handler: (data: unknown) => void) => () => void
        attach: (label: string, data: unknown) => void
      }>
    }
  }
}

const backend = "http://ly-dev:8020"
const chatEl = ref<HTMLElement | null>(null)
const sessionId = ref("")
const errorMsg = ref("")
const commands = ref<string[]>([])
const visible = ref(true)

onMounted(() => {
  if (!window.BladeAgent) {
    errorMsg.value = "SDK 加载失败：请检查 index.html 中 blade-agent.js 的地址是否正确"
    return
  }
  const el = chatEl.value
  if (!el) return
  el.addEventListener("blade-session-ready", async () => {
    try {
      const chat = await window.BladeAgent!.getChat(el)
      sessionId.value = chat.sessionId
      errorMsg.value = ""
      chat.onCommand("map.highlight", (data) => {
        commands.value.push(JSON.stringify(data))
      })
    } catch (err) {
      errorMsg.value = String(err instanceof Error ? err.message : err)
    }
  })
})

async function attachPoint() {
  if (!window.BladeAgent) return
  try {
    const chat = await window.BladeAgent.getChat(chatEl.value)
    chat.attach("选中点位", { lng: 116.4, lat: 39.9, name: "天安门" })
  } catch (err) {
    errorMsg.value = String(err instanceof Error ? err.message : err)
  }
}
</script>

<template>
  <main style="max-width: 720px; margin: 0 auto; padding: 24px; font-family: sans-serif">
    <h1>Blade Agent · Vue 接入示例</h1>
    <p v-if="errorMsg" style="color: #dc2626; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 12px; margin-bottom: 16px">
      {{ errorMsg }}
    </p>
    <p>
      会话：<code>{{ sessionId || "连接中..." }}</code>
      <button style="margin-left: 12px" @click="attachPoint">附加一个点位到输入框</button>
      <button style="margin-left: 8px" @click="visible = !visible">
        {{ visible ? "卸载组件" : "重新挂载" }}
      </button>
    </p>
    <blade-chat
      v-if="visible"
      ref="chatEl"
      :base-url="backend"
      style="display: block; height: 560px; border: 1px solid #ddd; border-radius: 8px"
    ></blade-chat>
    <section v-if="commands.length">
      <h2>收到的智能体指令</h2>
      <pre v-for="(c, i) in commands" :key="i">{{ c }}</pre>
    </section>
  </main>
</template>
