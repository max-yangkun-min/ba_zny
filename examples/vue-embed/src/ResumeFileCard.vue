<script setup lang="ts">
import type { ToolCallInfo } from "@blade-hq/agent-client"
import { computed } from "vue"

// defineMountRenderer 把区块数据作为 data prop 传进来；工具运行中参数会逐步到齐，这里原地更新
const props = defineProps<{ data: { toolCall: ToolCallInfo } }>()

const path = computed(() => {
  try {
    return (JSON.parse(props.data.toolCall.arguments || "{}") as { file_path?: string }).file_path ?? ""
  } catch {
    return ""
  }
})
const done = computed(() => props.data.toolCall.status === "done")
const failed = computed(() => props.data.toolCall.status === "error")
</script>

<template>
  <div class="resume-file-card" :class="{ failed }">
    <span class="icon">📄</span>
    <span class="text">
      {{ failed ? "写入失败" : done ? "已写入简历文件" : "正在写入简历文件…" }}
      <code v-if="path">{{ path }}</code>
    </span>
  </div>
</template>

<style scoped>
.resume-file-card { display: flex; align-items: center; gap: 10px; margin: 6px 0; padding: 10px 14px; border: 1px solid #c9d6f5; border-radius: 10px; background: #f3f6ff; color: #2c3f7a; font-size: 14px; }
.resume-file-card.failed { border-color: #f1c0bb; background: #fff3f1; color: #a12d24; }
.text code { margin-left: 6px; font-size: 13px; }
</style>
