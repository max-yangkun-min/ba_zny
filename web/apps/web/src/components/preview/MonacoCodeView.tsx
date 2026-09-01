import { Editor } from "@monaco-editor/react"
import { getCodeLanguageFromFilename, resolveEffectiveTheme, useUiStore } from "@/agent"
import { setupMonaco } from "@/lib/monaco-setup"

setupMonaco()

/**
 * 只读代码预览的 VSCode 观感：行号、缩进竖线、括号对高亮、代码折叠。
 * 字号/行高/配色采用 GitHub Light/Dark 代码配色（见 monaco-setup.ts）。
 *
 * fontFamily 必须是具体字体名：Monaco 用 canvas 测量字宽，解析不了 CSS var()。
 * 优先系统原生等宽（Windows Cascadia/Consolas、macOS SF Mono/Menlo），渲染最清晰。
 */
const OPTIONS = {
  readOnly: true,
  domReadOnly: true,
  automaticLayout: true,
  minimap: { enabled: false },
  lineNumbers: "on",
  lineNumbersMinChars: 3,
  guides: { indentation: true, bracketPairs: true, highlightActiveIndentation: true },
  folding: true,
  // Windows Chrome 的 ui-monospace 即 Consolas；行高 1.55 左右排版才紧凑。
  fontSize: 13,
  lineHeight: 20,
  fontFamily: 'Consolas, ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Microsoft YaHei", monospace',
  fontLigatures: false,
  scrollBeyondLastLine: false,
  renderLineHighlight: "none",
  occurrencesHighlight: "off",
  selectionHighlight: false,
  wordWrap: "off",
  smoothScrolling: true,
  contextmenu: false,
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, alwaysConsumeMouseWheel: false },
  padding: { top: 14, bottom: 14 },
  stickyScroll: { enabled: false },
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
} as const

export function MonacoCodeView({
  content,
  filePath,
  placeholder,
  compact = false,
}: {
  content: string
  filePath: string
  placeholder: string
  compact?: boolean
}) {
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const detectedLanguage = getCodeLanguageFromFilename(filePath)
  // Only override IDs backed by a language worker. For other extensions, keep
  // Monaco's path-based inference (the Shiki language names are not all Monaco IDs).
  const language =
    detectedLanguage === "typescript" || detectedLanguage === "tsx"
      ? "typescript"
      : detectedLanguage === "javascript" || detectedLanguage === "jsx"
        ? "javascript"
        : detectedLanguage === "json" ||
            (detectedLanguage === "css" && filePath.toLowerCase().endsWith(".css")) ||
            detectedLanguage === "html"
          ? detectedLanguage
          : undefined

  if (!content.trim()) {
    return (
      <div className="flex min-h-full items-start p-4 text-sm text-[hsl(var(--muted-foreground))]">
        {placeholder}
      </div>
    )
  }

  return (
    <div className="h-full min-h-0 bg-[hsl(var(--background))]">
      <Editor
        path={filePath}
        language={language}
        value={content}
        theme={effectiveTheme === "dark" ? "blade-dark" : "blade-light"}
        options={
          compact
            ? {
                ...OPTIONS,
                fontSize: 11,
                lineHeight: 17,
                lineNumbersMinChars: 2,
                padding: { top: 9, bottom: 9 },
              }
            : OPTIONS
        }
        loading={
          <div className="flex h-full items-center justify-center text-xs text-[hsl(var(--muted-foreground))]">
            加载中...
          </div>
        }
      />
    </div>
  )
}
