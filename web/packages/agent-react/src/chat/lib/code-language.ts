/** 代码块语言名 / 文件扩展名到高亮语言的映射（高亮本身由宿主注入，见 runtime/environment）。 */
export const SUPPORTED_LANGUAGES = [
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

