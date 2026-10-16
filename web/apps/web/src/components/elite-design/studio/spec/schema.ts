
export type Source = 'user' | 'assumed'

export interface Assumption {
  id: string
  screenId: string
  anchorId?: string
  statement: string
}

export interface Concern {
  id: string
  statement: string
  source: Source
  priority: number
  coveredByScreens: string[]
  anchors: string[]
}

export interface Module {
  id: string
  name: string
  purpose: string
  screens: string[]
}

export interface Mutation {
  path: string
  op: 'set' | 'inc' | 'toggle' | 'push' | 'remove'
  value?: unknown
}

export interface StepAction {
  type: 'click' | 'input' | 'select' | 'navigate' | 'none'
  value?: string
  typeSpeedMs?: number
  mutate?: Mutation[]
}

export interface Screen {
  id: string
  name: string
  moduleId: string
  anchors: string[]
  file?: string
  html?: string
  mockState?: Record<string, unknown>
}

export interface Entity {
  id: string
  name: string
  fields: string[]
}

export interface Relation {
  from: string
  to: string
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
  dependsOn: string[]
  basedOn?: string
  approach?: string
  complexity?: string
  inputs?: string
  outputs?: string
  notes?: string[]
}

export interface TourStep {
  screenId: string
  anchorId: string
  callout: string
  assumptionId?: string
}

export interface StoryStep {
  screenId: string
  anchorId: string
  action: StepAction
  subtitle: string
}

export interface UserStory {
  id: string
  name: string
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
  css?: string
}


export const screenById = (spec: ProductSpec, id: string): Screen | undefined =>
  spec.screens.find((s) => s.id === id)

export const moduleScreens = (spec: ProductSpec, moduleId: string): Screen[] =>
  spec.screens.filter((s) => s.moduleId === moduleId)

export const assumptionById = (spec: ProductSpec, id: string): Assumption | undefined =>
  spec.assumptions.find((a) => a.id === id)

export const sortedConcerns = (spec: ProductSpec): Concern[] =>
  [...spec.concerns].sort((a, b) => a.priority - b.priority)
