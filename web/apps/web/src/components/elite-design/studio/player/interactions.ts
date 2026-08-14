import type { ProductSpec, Mutation } from '@/components/elite-design/studio/spec/schema'

export interface Interaction {
  mutate?: Mutation[]
  next?: string // 目标 screenId
}
// screenId -> anchorId -> Interaction
export type InteractionMap = Record<string, Record<string, Interaction>>

// 从用户故事投影出"点击行为"：某屏某锚点点了会改哪些数据、会跳到哪一屏。
// 这让原型在手动模式下能真正被点——交互是"故事在交互层的投影"。
export function buildInteractionMap(spec: ProductSpec): InteractionMap {
  const map: InteractionMap = {}
  for (const story of spec.userStories) {
    story.steps.forEach((step, i) => {
      const s = step.screenId
      const a = step.anchorId
      const nextStep = story.steps[i + 1]
      const next = nextStep && nextStep.screenId !== s ? nextStep.screenId : undefined
      map[s] ??= {}
      const existing = map[s][a]
      if (!existing) {
        map[s][a] = { mutate: step.action.mutate, next }
      } else {
        if (!existing.mutate && step.action.mutate) existing.mutate = step.action.mutate
        if (!existing.next && next) existing.next = next
      }
    })
  }
  return map
}
