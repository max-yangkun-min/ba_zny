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
