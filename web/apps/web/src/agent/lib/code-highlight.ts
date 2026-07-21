import { useEffect, useMemo, useState } from "react"

const DARK_THEME = "github-dark-default"
const LIGHT_THEME = "github-light-default"

const SUPPORTED_LANGUAGES = [
  "python",
  "javascript",
  "typescript",
  "tsx",
  "jsx",
  "yaml",
  "markdown",
  "bash",
  "json",
  "go",
  "rust",
  "css",
  "html",
] as const

export type SupportedCodeLanguage = (typeof SUPPORTED_LANGUAGES)[number]

const LANGUAGE_ALIASES: Record<string, SupportedCodeLanguage> = {
  bash: "bash",
  css: "css",
  go: "go",
  golang: "go",
  htm: "html",
  html: "html",
  javascript: "javascript",
  js: "javascript",
  json: "json",
  jsonc: "json",
  jsx: "jsx",
  markdown: "markdown",
  md: "markdown",
  py: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  scss: "css",
  sh: "bash",
  shell: "bash",
  ts: "typescript",
  tsx: "tsx",
  typescript: "typescript",
  yaml: "yaml",
  yml: "yaml",
  zsh: "bash",
}

const FILE_EXTENSION_ALIASES: Record<string, SupportedCodeLanguage> = {
  ".bash": "bash",
  ".css": "css",
  ".go": "go",
  ".htm": "html",
  ".html": "html",
  ".js": "javascript",
  ".json": "json",
  ".jsonc": "json",
  ".jsx": "jsx",
  ".md": "markdown",
  ".mdx": "markdown",
  ".py": "python",
  ".rs": "rust",
  ".scss": "css",
  ".sh": "bash",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".zsh": "bash",
}

type CodeHighlighter = {
  codeToHtml: (
    code: string,
    options: {
      lang: SupportedCodeLanguage
      themes: { light: string; dark: string }
      defaultColor?: false
    },
  ) => string
}

let highlighterPromise: Promise<CodeHighlighter> | null = null

const CACHE_MAX_SIZE = 200
const highlightCache = new Map<string, Promise<string | null>>()

export function normalizeCodeLanguage(language?: string | null): SupportedCodeLanguage | null {
  if (!language) return null

  return LANGUAGE_ALIASES[language.trim().toLowerCase()] ?? null
}

export function getCodeLanguageFromFilename(filePath?: string | null): SupportedCodeLanguage | null {
  if (!filePath) return null

  const dotIndex = filePath.lastIndexOf(".")
  if (dotIndex < 0) return null

  return FILE_EXTENSION_ALIASES[filePath.slice(dotIndex).toLowerCase()] ?? null
}

export function useHighlightedCodeHtml(code: string, language?: string | null) {
  const normalizedLanguage = useMemo(() => normalizeCodeLanguage(language), [language])
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    setHighlightedHtml(null)

    if (!normalizedLanguage) {
      return () => {
        cancelled = true
      }
    }

    void highlightCodeToInnerHtml(code, normalizedLanguage).then((result) => {
      if (!cancelled) {
        setHighlightedHtml(result)
      }
    })

    return () => {
      cancelled = true
    }
  }, [code, normalizedLanguage])

  return { highlightedHtml, language: normalizedLanguage }
}

async function highlightCodeToInnerHtml(code: string, language: SupportedCodeLanguage) {
  const cacheKey = `${language}\u0000${code}`
  const cached = highlightCache.get(cacheKey)

  if (cached) {
    return cached
  }

  const request = loadCodeHighlighter()
    .then((highlighter) => {
      const html = highlighter.codeToHtml(code, {
        lang: language,
        themes: { light: LIGHT_THEME, dark: DARK_THEME },
        defaultColor: false,
      })
      return extractInnerCodeHtml(html)
    })
    .catch(() => {
      highlightCache.delete(cacheKey)
      return null
    })

  if (highlightCache.size >= CACHE_MAX_SIZE) {
    const oldest = highlightCache.keys().next().value
    if (oldest !== undefined) highlightCache.delete(oldest)
  }
  highlightCache.set(cacheKey, request)
  return request
}

async function loadCodeHighlighter(): Promise<CodeHighlighter> {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("@shikijs/langs/bash"),
      import("@shikijs/langs/css"),
      import("@shikijs/langs/go"),
      import("@shikijs/langs/html"),
      import("@shikijs/langs/javascript"),
      import("@shikijs/langs/json"),
      import("@shikijs/langs/jsx"),
      import("@shikijs/langs/markdown"),
      import("@shikijs/langs/python"),
      import("@shikijs/langs/rust"),
      import("@shikijs/langs/tsx"),
      import("@shikijs/langs/typescript"),
      import("@shikijs/langs/yaml"),
      import("@shikijs/themes/github-dark-default"),
      import("@shikijs/themes/github-light-default"),
    ]).then(
      ([
        core,
        engine,
        bash,
        css,
        go,
        html,
        javascript,
        json,
        jsx,
        markdown,
        python,
        rust,
        tsx,
        typescript,
        yaml,
        darkTheme,
        lightTheme,
      ]) =>
        core.createHighlighterCore({
          engine: engine.createJavaScriptRegexEngine(),
          langs: [
            bash.default,
            css.default,
            go.default,
            html.default,
            javascript.default,
            json.default,
            jsx.default,
            markdown.default,
            python.default,
            rust.default,
            tsx.default,
            typescript.default,
            yaml.default,
          ],
          themes: [darkTheme.default, lightTheme.default],
        }),
    ).catch((err) => {
      highlighterPromise = null
      throw err
    })
  }

  return highlighterPromise as Promise<CodeHighlighter>
}

function extractInnerCodeHtml(html: string) {
  const match = html.match(/<code[^>]*>([\s\S]*)<\/code><\/pre>\s*$/)
  return match?.[1] ?? null
}
