import type { BladeClient } from "@blade-hq/agent-kit/client"
import { requestJson, requestText } from "@/lib/http"

export interface StepDefinition {
  id: string
  name: string
  desc: string
  dir: string
}

export interface StepArtifact {
  step: StepDefinition
  ready: boolean
  figureUrl: string | null
  summary: string | null
  data: Record<string, unknown> | null
}

export const STRIKE_STEPS: StepDefinition[] = [
  { id: "S1", name: "原始数据快照", desc: "态势感知 · 编队定位", dir: "step1_态势分析" },
  { id: "S2", name: "威胁评估矩阵", desc: "加权评分 · 优先级排序", dir: "step2_威胁识别" },
  { id: "S3", name: "航渡路线图", desc: "射程圈 · 航渡终点", dir: "step3_航渡部署" },
  { id: "S4", name: "攻击阵型展开", desc: "多轴阵位 · 射程覆盖", dir: "step4_兵力部署" },
  { id: "S5", name: "弹目分配矩阵", desc: "弹种 × 目标 分配表", dir: "step5_武器配置" },
  { id: "S6", name: "多弹道协同", desc: "高/中/低弹道 · 3D视角", dir: "step6_立体打击" },
  { id: "S7", name: "同时弹着时序", desc: "TOT同步 · 发射延迟", dir: "step7_航线规划" },
  { id: "S8", name: "萨尔沃攻防推演", desc: "多轮齐射交换 · 战损", dir: "step8_齐射方案" },
  { id: "S9", name: "综合战场态势", desc: "最终报告 · 可复核", dir: "step9_综合态势" },
]

function filePath(step: StepDefinition, fileName: string) {
  return `${step.dir}/${fileName}`
}

async function fetchOptionalText(url: string): Promise<string | null> {
  return requestText(url, undefined, { enableGlobalError: false }).catch(() => null)
}

async function fetchOptionalJson(url: string): Promise<Record<string, unknown> | null> {
  try {
    const value = await requestJson<unknown>(url, undefined, { enableGlobalError: false })
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export async function loadStepArtifact(
  client: BladeClient,
  sessionId: string,
  step: StepDefinition,
): Promise<StepArtifact> {
  const entries = await client.sessions.listDir(sessionId, step.dir).catch(() => [])
  const names = new Set(entries.map((entry) => entry.name))
  const figureUrl = names.has("figure.png")
    ? client.buildAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath(step, "figure.png"))}`)
    : null
  const summaryUrl = client.buildAuthedUrl(
    `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath(step, "summary.md"))}`,
  )
  const dataUrl = client.buildAuthedUrl(
    `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath(step, "data.json"))}`,
  )

  const [summary, data] = await Promise.all([
    names.has("summary.md") ? fetchOptionalText(summaryUrl) : Promise.resolve(null),
    names.has("data.json") ? fetchOptionalJson(dataUrl) : Promise.resolve(null),
  ])

  return {
    step,
    ready: names.size > 0,
    figureUrl,
    summary,
    data,
  }
}

export async function loadStrikeArtifacts(client: BladeClient, sessionId: string): Promise<StepArtifact[]> {
  return Promise.all(STRIKE_STEPS.map((step) => loadStepArtifact(client, sessionId, step)))
}
