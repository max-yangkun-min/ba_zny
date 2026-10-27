const FRONTMATTER_PATTERN = /^(---\r?\n[\s\S]*?\r?\n---)(?:\r?\n|$)/

export function splitFrontmatter(content: string): {
  frontmatter: string | null
  body: string
} {
  const match = content.match(FRONTMATTER_PATTERN)

  if (!match) {
    return {
      frontmatter: null,
      body: content,
    }
  }

  return {
    frontmatter: match[1],
    body: content.slice(match[0].length),
  }
}

export function mergeFrontmatter(frontmatter: string | null, body: string) {
  if (!frontmatter) {
    return body
  }

  return `${frontmatter}\n${body}`
}

/** 只认顶层 `key: value`(含 `>` / `|` 块和缩进续行、首尾引号),够技能头用;认不出就返回 null 交给调用方原样显示。 */
export function parseFrontmatter(frontmatter: string): Record<string, string> | null {
  const lines = frontmatter.split(/\r?\n/).slice(1, -1)
  const fields: Record<string, string> = {}
  let current: string | null = null
  for (const line of lines) {
    const top = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/)
    if (top) {
      current = top[1]
      fields[current] = /^[>|][+-]?$/.test(top[2]) ? "" : top[2]
      continue
    }
    if (!line.trim()) continue
    if (current === null || !/^\s/.test(line)) return null
    fields[current] = fields[current] ? `${fields[current]} ${line.trim()}` : line.trim()
  }
  for (const key of Object.keys(fields)) {
    fields[key] = fields[key].replace(/^(["'])([\s\S]*)\1$/, "$2")
  }
  return fields
}
