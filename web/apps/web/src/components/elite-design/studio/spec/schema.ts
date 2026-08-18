// ProductSpec —— 整个应用的承重主梁。
// 对话产出它，渲染器/Player/三视角/导出都只是它的纯投影。
// 参见 design-record.html。

/** 字段出处：用户明说的 vs 智能体大胆假设的（假设可被用户一句话否决）。 */
export type Source = 'user' | 'assumed'

/** 一条被标注的假设——承重的否决抓手。 */
export interface Assumption {
  id: string
  /** 挂在哪个屏 / 哪个锚点上（用于在原型上标出位置） */
  screenId: string
  anchorId?: string
  /** 说给用户听的话，例如「支付默认用余额」 */
  statement: string
}

/** 关切点：贯穿全局的主线。原型要对齐它，演示要围绕它展开。 */
export interface Concern {
  id: string
  statement: string
  source: Source
  /** 数字越小越靠前、越重点演示 */
  priority: number
  /** 对齐：哪些屏承载了它 */
  coveredByScreens: string[]
  /** 支持：承载它、且必须可交互的锚点 */
  anchors: string[]
}

export interface Module {
  id: string
  name: string
  purpose: string
  screens: string[] // screenId[]
}

/** 对 mockState 的一次声明式改动。 */
export interface Mutation {
  path: string // 形如 "cart.count" / "items"
  op: 'set' | 'inc' | 'toggle' | 'push' | 'remove'
  value?: unknown
}

/** 演示步骤里的动作：一个字段派多个用场（驱动状态 / 拼鼠标微标 / 见 subtitle）。 */
export interface StepAction {
  type: 'click' | 'input' | 'select' | 'navigate' | 'none'
  /** 动作的值：
   *  - type:'input' —— 要"敲进去"的文字。演示时会**逐字打字**（打字机效果），
   *    并把内容实时写入该步 anchorId 指向的输入框（触发它自身的 oninput）。
   *  - type:'select' —— 选中的选项文案，用于鼠标微标。 */
  value?: string
  /** 逐字输入的每字间隔（ms）；省略则按步长自适应。仅 type:'input' 生效。 */
  typeSpeedMs?: number
  /** 点击后对 mockState 的改动，制造"点了会动"的假交互 */
  mutate?: Mutation[]
}

export interface Screen {
  id: string
  name: string
  moduleId: string
  /** 契约：演示脚本会指向的锚点集合，重生成时不可删 */
  anchors: string[]
  /** 独立可看的原型 HTML 文件路径（相对 product-spec/，如 screens/s-list.html）。
   *  智能体产出的完整自包含页面就在这些文件里，与 spec.json 分离。 */
  file?: string
  /** 屏幕 HTML 内容：内置案例直接内嵌（片段+模板）；会话产物由 file 加载后填入（完整自包含文档）。 */
  html?: string
  /** 本屏假数据；内置案例用它做模板渲染与假交互（会话产物为具体页面，可不需要） */
  mockState?: Record<string, unknown>
}

export interface Entity {
  id: string
  name: string
  fields: string[]
}

export interface Relation {
  from: string // entityId
  to: string // entityId
  type: '1-1' | '1-n' | 'n-n' | 'ref'
  label?: string
}

export interface DataModel {
  entities: Entity[]
  relations: Relation[]
}

export interface Algorithm {
  id: string
  name: string
  purpose: string
  pseudocode: string
  dependsOn: string[] // entityId[]
  /** 更专业的展开说明（可选） */
  basedOn?: string // 理论基础/知名算法名，如 "Dijkstra 最短路"、"2-opt 局部搜索"、"3σ 异常检测"、"卡尔曼滤波"
  approach?: string // 原理（专业说辞）：为什么这么做、怎么做
  complexity?: string // 复杂度，如 O(n log n) 时间 / O(n) 空间
  inputs?: string // 输入
  outputs?: string // 输出
  /** 调参/边界/注意事项等要点（逐条） */
  notes?: string[]
}

/** 模块导览脚本的一步：聚光灯 + 说明文本（可携带一条假设）。 */
export interface TourStep {
  screenId: string
  anchorId: string
  callout: string
  assumptionId?: string
}

/** 用户故事的一步：模拟操作 + 字幕。 */
export interface StoryStep {
  screenId: string
  anchorId: string
  action: StepAction
  subtitle: string
}

export interface UserStory {
  id: string
  name: string
  /** 这条故事主要突出哪个关切点 */
  concernId?: string
  steps: StoryStep[]
}

export interface StyleTokens {
  accent: string
  radius: string
  density: 'compact' | 'cozy'
  fontScale: number
}

export interface ProductSpec {
  meta: {
    name: string
    oneLiner: string
    targetUser: string
  }
  concerns: Concern[]
  modules: Module[]
  screens: Screen[]
  dataModel: DataModel
  algorithms: Algorithm[]
  assumptions: Assumption[]
  moduleTour: TourStep[]
  userStories: UserStory[]
  style: StyleTokens
  /** 智能体为自己手写 HTML 里的自定义类生成的样式表；渲染器注入到原型里。
   *  这样"自由 HTML"用什么类名都能被样式覆盖，不受固定 pt-* 集合限制。 */
  css?: string
}

// ---- 便捷查询 ----

export const screenById = (spec: ProductSpec, id: string): Screen | undefined =>
  spec.screens.find((s) => s.id === id)

export const moduleScreens = (spec: ProductSpec, moduleId: string): Screen[] =>
  spec.screens.filter((s) => s.moduleId === moduleId)

export const assumptionById = (spec: ProductSpec, id: string): Assumption | undefined =>
  spec.assumptions.find((a) => a.id === id)

export const sortedConcerns = (spec: ProductSpec): Concern[] =>
  [...spec.concerns].sort((a, b) => a.priority - b.priority)
