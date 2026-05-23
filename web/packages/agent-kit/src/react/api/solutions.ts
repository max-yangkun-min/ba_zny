import type { SolutionsResource } from "../../client/resources/solutions"
import { getClient } from "./client"
export type * from "../../client/resources/solutions"
const r = (): SolutionsResource => getClient().solutions
export const fetchSolutions = (...args: Parameters<SolutionsResource["fetchSolutions"]>) => r().fetchSolutions(...args)
export const fetchSolutionFile = (...args: Parameters<SolutionsResource["fetchSolutionFile"]>) => r().fetchSolutionFile(...args)
export const fetchSolutionBizRoles = (...args: Parameters<SolutionsResource["fetchSolutionBizRoles"]>) => r().fetchSolutionBizRoles(...args)
