/** Vite app entry documents need the app server to transform their module graph. */
export function isViteAppEntryHtml(filePath: string | undefined, content: string): boolean {
  const fileName = filePath?.split(/[\\/]/).pop()?.toLowerCase()
  if (fileName !== "index.html") return false

  const scriptTags = content.match(/<script\b[^>]*>/gi) ?? []
  return scriptTags.some((tag) => {
    if (!/\btype\s*=\s*(?:"module"|'module'|module)(?=\s|>)/i.test(tag)) return false
    const src = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(tag)
    const source = src?.[1] ?? src?.[2] ?? src?.[3] ?? ""
    // Plain JavaScript modules run in browsers without Vite. TypeScript and JSX
    // entrypoints need a transform before the browser can execute them.
    return /(?:^|\/)src\/.*\.(?:ts|tsx|mts|mtsx|cts|ctsx|jsx)(?:[?#].*)?$/i.test(source)
  })
}
