import { SkillClient } from "./skill-client.js"
import type { SkillContent } from "./types.js"

const DEFAULT_MAX_DEPTH = 6

interface ParsedSkillContent extends SkillContent {
  body: string
}

export function extractRefs(body: string): string[] {
  const seen = new Set<string>()
  const refs: string[] = []

  for (const match of body.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const name = match[1]?.trim()
    if (!name || seen.has(name)) {
      continue
    }
    seen.add(name)
    refs.push(name)
  }

  return refs
}

export async function buildSkillTree(
  skillClient: SkillClient,
  skillName: string,
  maxDepth = DEFAULT_MAX_DEPTH,
): Promise<string> {
  const cache = new Map<string, Promise<ParsedSkillContent | null>>()
  const rootSkill = await readSkill(skillClient, skillName, cache)
  if (!rootSkill) {
    throw new Error(`Skill '${skillName}' not found`)
  }
  const rootRefs = extractRefs(rootSkill.body)

  if (rootRefs.length === 0) {
    return ""
  }

  const namespace = extractNamespace(skillName)
  const expanded = new Set<string>()
  const lines: string[] = []

  await buildTreeRecursive({
    skillClient,
    refs: rootRefs,
    prefix: "",
    ancestors: new Set<string>(),
    expanded,
    lines,
    depth: 1,
    maxDepth,
    namespace,
    cache,
  })

  return lines.join("\n")
}

interface BuildTreeContext {
  skillClient: SkillClient
  refs: string[]
  prefix: string
  ancestors: Set<string>
  expanded: Set<string>
  lines: string[]
  depth: number
  maxDepth: number
  namespace: string
  cache: Map<string, Promise<ParsedSkillContent | null>>
}

async function buildTreeRecursive(context: BuildTreeContext): Promise<void> {
  if (context.depth > context.maxDepth) {
    return
  }

  let index = 0

  for (const refName of context.refs) {
    if (context.ancestors.has(refName)) {
      index += 1
      const numbering = formatNumbering(context.prefix, index)
      context.lines.push(`${numbering} ${refName} (循环引用)`)
      continue
    }

    if (context.expanded.has(refName)) {
      index += 1
      const numbering = formatNumbering(context.prefix, index)
      context.lines.push(`${numbering} ${refName} (已展开)`)
      continue
    }

    const skill = await resolveSkill(refName, context.namespace, context.skillClient, context.cache)
    if (!skill) {
      index += 1
      const numbering = formatNumbering(context.prefix, index)
      context.lines.push(`${numbering} ${refName} (未解析)`)
      continue
    }

    index += 1
    const numbering = formatNumbering(context.prefix, index)
    context.lines.push(`${numbering} ${refName}`)
    context.expanded.add(refName)

    const childRefs = extractRefs(skill.body).filter((childRef) => childRef !== refName)
    if (childRefs.length > 0) {
      await buildTreeRecursive({
        ...context,
        refs: childRefs,
        prefix: `${numbering}.`,
        ancestors: new Set([...context.ancestors, refName]),
        depth: context.depth + 1,
      })
    }
  }
}

async function resolveSkill(
  refName: string,
  namespace: string,
  skillClient: SkillClient,
  cache: Map<string, Promise<ParsedSkillContent | null>>,
): Promise<ParsedSkillContent | null> {
  const candidates = namespace ? [`${namespace}${refName}`, refName] : [refName]

  for (const candidate of candidates) {
    const skill = await readSkill(skillClient, candidate, cache)
    if (skill) {
      return skill
    }
  }

  return null
}

async function readSkill(
  skillClient: SkillClient,
  skillName: string,
  cache: Map<string, Promise<ParsedSkillContent | null>>,
): Promise<ParsedSkillContent | null> {
  if (!cache.has(skillName)) {
    cache.set(
      skillName,
      skillClient
        .getContent(skillName)
        .then((skill) => normalizeSkillContent(skill))
        .catch(() => null),
    )
  }

  const cached = cache.get(skillName)
  return cached ? await cached : null
}

function normalizeSkillContent(skill: SkillContent): ParsedSkillContent {
  const body = splitFrontmatter(skill.content)

  return {
    ...skill,
    body,
  }
}

function splitFrontmatter(content: string): string {
  const match = content.match(/^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/)
  if (!match) {
    return content.trim()
  }

  return match[2].trim()
}

function extractNamespace(skillName: string): string {
  const lastSlashIndex = skillName.lastIndexOf("/")
  return lastSlashIndex >= 0 ? skillName.slice(0, lastSlashIndex + 1) : ""
}

function formatNumbering(prefix: string, index: number): string {
  return prefix ? `${prefix}${index}` : String(index)
}
