import type { ProductSpec } from './schema'

// 空 spec：切到「还没生成内容」的会话时用它占位，避免残留上一个案例的原型。
// 各列表均为空，控件/stage 都能安全渲染成空状态。
export function emptySpec(): ProductSpec {
  return {
    meta: { name: '', oneLiner: '', targetUser: '' },
    concerns: [],
    modules: [],
    screens: [],
    dataModel: { entities: [], relations: [] },
    algorithms: [],
    assumptions: [],
    moduleTour: [],
    userStories: [],
    style: { accent: '#4a57c4', radius: '14px', density: 'cozy', fontScale: 1 },
  }
}

// 是否为「无内容」spec：没有任何屏即视为空（尚未生成原型）。
export const isEmptySpec = (spec: ProductSpec): boolean => spec.screens.length === 0
