import Placeholder from "@tiptap/extension-placeholder"
import { EditorContent, type Editor, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Streamdown, defaultRehypePlugins } from "streamdown"
import { Markdown } from "tiptap-markdown"
import { EditorToolbar } from "./EditorToolbar"
import type { CollabEditorMode, CollabEditorProps } from "../types"
import { mergeFrontmatter, parseFrontmatter, splitFrontmatter } from "../utils/markdown"

const MAX_RICH_TEXT_BYTES = 200 * 1024

const VIEWER_CONTENT_CLASS_NAME =
  "min-h-[320px] w-full px-4 py-4 text-sm leading-7 text-[hsl(var(--foreground))] [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_p]:my-3 [&_h1]:mt-6 [&_h1]:text-3xl [&_h1]:font-semibold [&_h2]:mt-6 [&_h2]:text-2xl [&_h2]:font-semibold [&_h3]:mt-5 [&_h3]:text-xl [&_h3]:font-semibold [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 [&_blockquote]:my-4 [&_blockquote]:border-l-2 [&_blockquote]:border-[hsl(var(--border))] [&_blockquote]:pl-4 [&_blockquote]:text-[hsl(var(--muted-foreground))] [&_hr]:my-5 [&_hr]:border-[hsl(var(--border))] [&_pre]:my-4 [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:border [&_pre]:border-[hsl(var(--border))] [&_pre]:bg-[hsl(var(--muted))] [&_pre]:p-4 [&_pre]:font-mono [&_pre]:text-xs [&_code]:rounded [&_code]:bg-[hsl(var(--muted)/0.6)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.9em] [&_pre_code]:bg-transparent [&_pre_code]:p-0"

const EDITOR_CONTENT_CLASS_NAME = `${VIEWER_CONTENT_CLASS_NAME} outline-none [&_.is-editor-empty:first-child::before]:pointer-events-none [&_.is-editor-empty:first-child::before]:float-left [&_.is-editor-empty:first-child::before]:h-0 [&_.is-editor-empty:first-child::before]:text-[hsl(var(--muted-foreground))] [&_.is-editor-empty:first-child::before]:content-[attr(data-placeholder)]`

type HastNode = {
  type?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

function isMarkdownFile(filePath: string) {
  return /\.(md|markdown)$/i.test(filePath)
}

function getContentSize(content: string) {
  return new TextEncoder().encode(content).length
}

function getMarkdown(editor: { storage: unknown } | null) {
  const storage = editor?.storage as
    | {
        markdown?: {
          getMarkdown?: () => string
        }
      }
    | undefined

  return storage?.markdown?.getMarkdown?.() ?? ""
}

function syncMarkdownEditorContent(editor: Editor, content: string) {
  if (content.length === 0) {
    editor.commands.clearContent(false)
    return
  }

  editor.commands.setContent(content, { emitUpdate: false })
}

function getModeLabel(mode: CollabEditorMode) {
  switch (mode) {
    case "preview":
      return "预览"
    case "source":
      return "源码"
    case "wysiwyg":
      return "编辑"
  }
}

const iconProps = {
  width: 13,
  height: 13,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
}

function EyeIcon() {
  return (
    <svg aria-hidden="true" {...iconProps}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

function CodeIcon() {
  return (
    <svg aria-hidden="true" {...iconProps}>
      <polyline points="16 18 22 12 16 6" />
      <polyline points="8 6 2 12 8 18" />
    </svg>
  )
}

function PencilIcon() {
  return (
    <svg aria-hidden="true" {...iconProps}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  )
}

const MODE_ICON: Record<CollabEditorMode, () => ReactElement> = {
  preview: EyeIcon,
  source: CodeIcon,
  wysiwyg: PencilIcon,
}

function visitImageNodes(node: HastNode, visitor: (node: HastNode) => void) {
  if (node.type === "element" && node.tagName === "img") {
    visitor(node)
  }
  for (const child of node.children ?? []) {
    visitImageNodes(child, visitor)
  }
}

function createPreviewAssetRehypePlugin(
  filePath: string,
  resolvePreviewAssetUrl: (assetUrl: string, filePath: string) => string,
) {
  return () => (tree: HastNode) => {
    visitImageNodes(tree, (node) => {
      const src = node.properties?.src
      if (typeof src !== "string") {
        return
      }
      const resolved = resolvePreviewAssetUrl(src, filePath)
      if (resolved !== src) {
        node.properties = {
          ...node.properties,
          src: resolved,
        }
      }
    })
  }
}

function FrontmatterBlock({ frontmatter }: { frontmatter: string }) {
  const fields = useMemo(() => parseFrontmatter(frontmatter), [frontmatter])
  const title = fields?.name || fields?.title
  if (!fields || (!title && !fields.description)) {
    return (
      <div className="border-b border-[hsl(var(--border))] px-4 py-4">
        <pre className="overflow-x-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.45] p-4 font-mono text-xs leading-6 text-[hsl(var(--muted-foreground))]">
          <code>{frontmatter}</code>
        </pre>
      </div>
    )
  }
  const extra = Object.entries(fields).filter(([key]) => !["name", "title", "description"].includes(key))
  return (
    <div className="px-4 pt-4">
      <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3" title="开头的技能信息；要修改请切到「源码」">
        {title ? <div className="text-base font-semibold text-[hsl(var(--foreground))]">{title}</div> : null}
        {fields.description ? (
          <p className="mt-1 text-[13px] leading-6 text-[hsl(var(--muted-foreground))]">{fields.description}</p>
        ) : null}
        {extra.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[hsl(var(--muted-foreground))]">
            {extra.map(([key, value]) => (
              <span key={key}>
                <code className="font-mono">{key}</code> {value}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function EditorModeSwitch({
  modes,
  mode,
  onModeChange,
  labels,
  icons,
}: {
  modes: CollabEditorMode[]
  mode: CollabEditorMode
  onModeChange: (mode: CollabEditorMode) => void
  /** 外层改叫法时用,如技能编辑器把源码模式叫「编辑」 */
  labels?: Partial<Record<CollabEditorMode, string>>
  icons?: Partial<Record<CollabEditorMode, CollabEditorMode>>
}) {
  return (
    <div className="flex items-center gap-0.5 rounded-lg bg-[hsl(var(--muted))/0.6] p-0.5">
      {modes.map((nextMode) => {
        const active = mode === nextMode
        const Icon = MODE_ICON[icons?.[nextMode] ?? nextMode]
        const label = labels?.[nextMode] ?? getModeLabel(nextMode)

        return (
          <button
            key={nextMode}
            type="button"
            onClick={() => onModeChange(nextMode)}
            title={label}
            aria-label={label}
            aria-pressed={active}
            className={[
              "flex items-center gap-1.5 rounded-md text-[12px] font-medium transition-colors",
              active
                ? "bg-[hsl(var(--background))] px-2.5 py-1 text-[hsl(var(--foreground))] shadow-sm"
                : "px-1.5 py-1 text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
            ].join(" ")}
          >
            <Icon />
            {active ? <span>{label}</span> : null}
          </button>
        )
      })}
    </div>
  )
}

interface PreviewPaneProps {
  content: string
  isMarkdown: boolean
  filePath: string
  placeholder: string
  resolvePreviewAssetUrl?: (assetUrl: string, filePath: string) => string
  renderCodePreview?: CollabEditorProps["renderCodePreview"]
}

function PreviewPane({
  content,
  isMarkdown,
  filePath,
  placeholder,
  resolvePreviewAssetUrl,
  renderCodePreview,
}: PreviewPaneProps) {
  const hasContent = content.length > 0
  const { frontmatter, body } = useMemo(() => splitFrontmatter(content), [content])
  const rehypePlugins = useMemo(() => {
    if (!resolvePreviewAssetUrl) {
      return undefined
    }
    return [
      defaultRehypePlugins.raw,
      defaultRehypePlugins.sanitize,
      createPreviewAssetRehypePlugin(filePath, resolvePreviewAssetUrl),
      defaultRehypePlugins.harden,
    ]
  }, [filePath, resolvePreviewAssetUrl])

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-[hsl(var(--background))]">
      {hasContent ? (
        isMarkdown ? (
          <>
            {frontmatter ? <FrontmatterBlock frontmatter={frontmatter} /> : null}
            {body.length > 0 ? (
              <div className={VIEWER_CONTENT_CLASS_NAME}>
                <Streamdown
                  rehypePlugins={rehypePlugins}
                  urlTransform={(url, key) => {
                    if (key !== "src") {
                      return url
                    }
                    return resolvePreviewAssetUrl?.(url, filePath) ?? url
                  }}
                >
                  {body}
                </Streamdown>
              </div>
            ) : null}
          </>
        ) : (
          renderCodePreview?.({ content, filePath, placeholder }) ?? (
            <pre className={`${VIEWER_CONTENT_CLASS_NAME} whitespace-pre-wrap break-words font-mono text-[13px] leading-6`}>
              {content}
            </pre>
          )
        )
      ) : (
        <div className="flex min-h-full items-start p-4 text-sm text-[hsl(var(--muted-foreground))]">
          {placeholder}
        </div>
      )}
    </div>
  )
}

interface SourceEditorPaneProps {
  content: string
  onChange: (text: string) => void
  placeholder: string
  readOnly: boolean
  isLoading: boolean
}

function SourceEditorPane({
  content,
  onChange,
  placeholder,
  readOnly,
  isLoading,
}: SourceEditorPaneProps) {
  return (
    <div className="min-h-0 flex-1 bg-[hsl(var(--background))]">
      <textarea
        value={content}
        onChange={(event) => onChange(event.target.value)}
        disabled={readOnly || isLoading}
        placeholder={placeholder}
        className="h-full w-full resize-none border-0 bg-[hsl(var(--background))] p-4 font-mono text-sm leading-6 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))] disabled:opacity-50"
      />
    </div>
  )
}

interface RichTextEditorPaneProps {
  content: string
  sourceContent: string
  frontmatter: string | null
  onChange: (text: string) => void
  placeholder: string
  readOnly: boolean
  isLoading: boolean
  onBaselineNormalized?: (normalizedContent: string, sourceContent: string) => void
}

function RichTextEditorPane({
  content,
  sourceContent,
  frontmatter,
  onChange,
  placeholder,
  readOnly,
  isLoading,
  onBaselineNormalized,
}: RichTextEditorPaneProps) {
  const latestContentRef = useRef(content)
  const initializedRef = useRef(false)
  const isSyncingContentRef = useRef(false)

  useEffect(() => {
    latestContentRef.current = content
  }, [content])

  const finalizeInitialization = useCallback(() => {
    queueMicrotask(() => {
      isSyncingContentRef.current = false
      initializedRef.current = true
    })
  }, [])

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit,
      Markdown.configure({
        html: false,
        transformPastedText: true,
        transformCopiedText: true,
      }),
      Placeholder.configure({
        placeholder,
      }),
    ],
    content: "",
    editable: !(readOnly || isLoading),
    onCreate: ({ editor }) => {
      latestContentRef.current = content
      isSyncingContentRef.current = true
      syncMarkdownEditorContent(editor, content)
      const normalized = getMarkdown(editor)
      if (normalized !== content && onBaselineNormalized) {
        onBaselineNormalized(
          mergeFrontmatter(frontmatter, normalized),
          sourceContent,
        )
      }
      finalizeInitialization()
    },
    onUpdate: ({ editor }) => {
      if (isSyncingContentRef.current || !initializedRef.current) {
        return
      }

      const nextMarkdown = getMarkdown(editor)

      if (nextMarkdown === latestContentRef.current) {
        return
      }

      latestContentRef.current = nextMarkdown
      onChange(mergeFrontmatter(frontmatter, nextMarkdown))
    },
    editorProps: {
      attributes: {
        class: EDITOR_CONTENT_CLASS_NAME,
      },
    },
  })

  useEffect(() => {
    if (!editor) {
      return
    }

    editor.setEditable(!(readOnly || isLoading))
  }, [editor, isLoading, readOnly])

  useEffect(() => {
    if (!editor) {
      return
    }

    const currentMarkdown = getMarkdown(editor)

    if (currentMarkdown === content) {
      return
    }

    isSyncingContentRef.current = true
    syncMarkdownEditorContent(editor, content)
    finalizeInitialization()
  }, [content, editor, finalizeInitialization])

  return (
    <>
      <EditorToolbar editor={editor} />
      <div className="min-h-0 flex-1 overflow-auto bg-[hsl(var(--background))]">
        {frontmatter ? <FrontmatterBlock frontmatter={frontmatter} /> : null}
        {editor ? (
          <EditorContent editor={editor} />
        ) : (
          <div className="flex min-h-full items-start p-4 text-sm text-[hsl(var(--muted-foreground))]">
            正在初始化编辑器...
          </div>
        )}
      </div>
    </>
  )
}

export function CollabEditor({
  content,
  onChange,
  filePath,
  readOnly = false,
  isLoading = false,
  placeholder = "开始编写...",
  onBaselineNormalized,
  mode: controlledMode,
  onModeChange,
  headerActions,
  headerStatus,
  hideHeader = false,
  resolvePreviewAssetUrl,
  renderCodePreview,
}: CollabEditorProps) {
  const markdownFile = useMemo(() => isMarkdownFile(filePath), [filePath])
  const contentSize = useMemo(() => getContentSize(content), [content])
  const shouldDisableWysiwyg = contentSize > MAX_RICH_TEXT_BYTES
  const wysiwygAvailable = markdownFile && !shouldDisableWysiwyg
  const availableModes = useMemo<CollabEditorMode[]>(
    () => (wysiwygAvailable ? ["preview", "source", "wysiwyg"] : ["preview", "source"]),
    [wysiwygAvailable],
  )
  const [uncontrolledMode, setUncontrolledMode] = useState<CollabEditorMode>("preview")
  const isModeControlled = controlledMode !== undefined
  const mode = controlledMode ?? uncontrolledMode
  const setMode = useCallback(
    (next: CollabEditorMode) => {
      if (!isModeControlled) {
        setUncontrolledMode(next)
      }
      onModeChange?.(next)
    },
    [isModeControlled, onModeChange],
  )
  const { frontmatter, body } = useMemo(() => splitFrontmatter(content), [content])
  const handleChange = useCallback(
    (nextContent: string) => {
      if (nextContent === content) {
        return
      }

      onChange(nextContent)
    },
    [content, onChange],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset mode when file changes
  useEffect(() => {
    if (!isModeControlled) {
      setUncontrolledMode("preview")
    }
  }, [filePath])

  useEffect(() => {
    if (!isModeControlled && !availableModes.includes(uncontrolledMode)) {
      setUncontrolledMode("preview")
    }
  }, [availableModes, isModeControlled, uncontrolledMode])

  const effectiveMode = availableModes.includes(mode) ? mode : "preview"
  const richTextEditorReady = body.length > 0 || !isLoading
  const richTextEditorKey = `${filePath}:${richTextEditorReady ? "loaded" : "loading"}`

  return (
    <div className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      {hideHeader ? null : <div
        className={
          isModeControlled
            ? "border-b border-[hsl(var(--border))] bg-muted/50 px-3.5 py-1"
            : "border-b border-[hsl(var(--border))] bg-muted/50 px-4 py-2"
        }
      >
        <div className="flex min-w-0 items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
          <span className="min-w-0 flex-1 truncate">{filePath}</span>
          {isLoading && <span className="shrink-0 text-[hsl(var(--foreground))]">加载中...</span>}
          {shouldDisableWysiwyg && markdownFile && (
            <span className="shrink-0 rounded-full border border-[hsl(var(--border))] px-2 py-0.5">
              大文件已禁用 WYSIWYG
            </span>
          )}
          {headerStatus ? <span className="shrink-0">{headerStatus}</span> : null}
          {isModeControlled && headerActions ? (
            <div className="flex shrink-0 items-center gap-1">{headerActions}</div>
          ) : null}
        </div>
        {!isModeControlled && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <EditorModeSwitch modes={availableModes} mode={effectiveMode} onModeChange={setMode} />
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">{headerActions}</div>
          </div>
        )}
      </div>}

      {effectiveMode === "preview" ? (
        <PreviewPane
          content={content}
          isMarkdown={markdownFile}
          filePath={filePath}
          placeholder={placeholder}
          resolvePreviewAssetUrl={resolvePreviewAssetUrl}
          renderCodePreview={renderCodePreview}
        />
      ) : effectiveMode === "source" ? (
        readOnly && renderCodePreview ? (
          <div className="min-h-0 flex-1 overflow-auto bg-[hsl(var(--background))]">
            {renderCodePreview({ content, filePath, placeholder })}
          </div>
        ) : (
          <SourceEditorPane
            content={content}
            onChange={handleChange}
            placeholder={placeholder}
            readOnly={readOnly}
            isLoading={isLoading}
          />
        )
      ) : richTextEditorReady ? (
        <RichTextEditorPane
          key={richTextEditorKey}
          content={body}
          sourceContent={content}
          frontmatter={frontmatter}
          onChange={handleChange}
          placeholder={placeholder}
          readOnly={readOnly}
          isLoading={isLoading}
          onBaselineNormalized={onBaselineNormalized}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto bg-[hsl(var(--background))]">
          {frontmatter ? <FrontmatterBlock frontmatter={frontmatter} /> : null}
          <div className="flex min-h-full items-start p-4 text-sm text-[hsl(var(--muted-foreground))]">
            加载中...
          </div>
        </div>
      )}
    </div>
  )
}
