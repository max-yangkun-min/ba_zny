import { SolutionsResource } from "./resources/solutions"
import { getClient } from "./client"
export type * from "./resources/solutions"
let inst: SolutionsResource | null = null
const r = (): SolutionsResource => {
  inst ??= new SolutionsResource(getClient())
  return inst
}
export const fetchSolutions = (...args: Parameters<SolutionsResource["fetchSolutions"]>) => r().fetchSolutions(...args)
export const fetchSolutionFile = (...args: Parameters<SolutionsResource["fetchSolutionFile"]>) => r().fetchSolutionFile(...args)
export const fetchLatestSolutionFile = (
  ...args: Parameters<SolutionsResource["fetchLatestSolutionFile"]>
) => r().fetchLatestSolutionFile(...args)
export const fetchSessionSolutionFile = (
  ...args: Parameters<SolutionsResource["fetchSessionSolutionFile"]>
) => r().fetchSessionSolutionFile(...args)
export const fetchSolutionBizRoles = (...args: Parameters<SolutionsResource["fetchSolutionBizRoles"]>) => r().fetchSolutionBizRoles(...args)
export const exportSolution = (...args: Parameters<SolutionsResource["exportSolution"]>) => r().exportSolution(...args)
export const publishSolution = (...args: Parameters<SolutionsResource["publishSolution"]>) => r().publishSolution(...args)
