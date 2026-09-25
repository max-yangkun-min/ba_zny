import type { ChatRenderMode as RenderMode } from "../runtime/environment"

export function visibleSkills<T extends { builtin?: boolean }>(skills: T[], mode: RenderMode): T[] {
  return mode === "developer" ? skills : skills.filter((skill) => !skill.builtin)
}

export function visibleSkillIds(
  ids: readonly string[],
  catalog: readonly { skill_id: string; builtin?: boolean }[] | undefined,
  mode: RenderMode,
): string[] {
  if (mode === "developer") return [...ids]
  if (!catalog) return []
  const builtins = new Set(catalog.filter((skill) => skill.builtin).map((skill) => skill.skill_id))
  return ids.filter((id) => !builtins.has(id))
}
