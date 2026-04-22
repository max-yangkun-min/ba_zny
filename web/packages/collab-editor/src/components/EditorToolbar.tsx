import type { Editor } from "@tiptap/react"
import type { EditorToolbarProps } from "../types"

type ToolbarAction = {
  label: string
  title: string
  isActive?: (editor: Editor) => boolean
  isDisabled?: (editor: Editor) => boolean
  run: (editor: Editor) => void
}

const ACTIONS: ToolbarAction[] = [
  {
    label: "H1",
    title: "标题 1",
    isActive: (editor) => editor.isActive("heading", { level: 1 }),
    isDisabled: (editor) => !editor.can().chain().focus().toggleHeading({ level: 1 }).run(),
    run: (editor) => {
      editor.chain().focus().toggleHeading({ level: 1 }).run()
    },
  },
  {
    label: "H2",
    title: "标题 2",
    isActive: (editor) => editor.isActive("heading", { level: 2 }),
    isDisabled: (editor) => !editor.can().chain().focus().toggleHeading({ level: 2 }).run(),
    run: (editor) => {
      editor.chain().focus().toggleHeading({ level: 2 }).run()
    },
  },
  {
    label: "H3",
    title: "标题 3",
    isActive: (editor) => editor.isActive("heading", { level: 3 }),
    isDisabled: (editor) => !editor.can().chain().focus().toggleHeading({ level: 3 }).run(),
    run: (editor) => {
      editor.chain().focus().toggleHeading({ level: 3 }).run()
    },
  },
  {
    label: "B",
    title: "加粗",
    isActive: (editor) => editor.isActive("bold"),
    isDisabled: (editor) => !editor.can().chain().focus().toggleBold().run(),
    run: (editor) => {
      editor.chain().focus().toggleBold().run()
    },
  },
  {
    label: "I",
    title: "斜体",
    isActive: (editor) => editor.isActive("italic"),
    isDisabled: (editor) => !editor.can().chain().focus().toggleItalic().run(),
    run: (editor) => {
      editor.chain().focus().toggleItalic().run()
    },
  },
  {
    label: "S",
    title: "删除线",
    isActive: (editor) => editor.isActive("strike"),
    isDisabled: (editor) => !editor.can().chain().focus().toggleStrike().run(),
    run: (editor) => {
      editor.chain().focus().toggleStrike().run()
    },
  },
  {
    label: "</>",
    title: "行内代码",
    isActive: (editor) => editor.isActive("code"),
    isDisabled: (editor) => !editor.can().chain().focus().toggleCode().run(),
    run: (editor) => {
      editor.chain().focus().toggleCode().run()
    },
  },
  {
    label: "UL",
    title: "无序列表",
    isActive: (editor) => editor.isActive("bulletList"),
    isDisabled: (editor) => !editor.can().chain().focus().toggleBulletList().run(),
    run: (editor) => {
      editor.chain().focus().toggleBulletList().run()
    },
  },
  {
    label: "OL",
    title: "有序列表",
    isActive: (editor) => editor.isActive("orderedList"),
    isDisabled: (editor) => !editor.can().chain().focus().toggleOrderedList().run(),
    run: (editor) => {
      editor.chain().focus().toggleOrderedList().run()
    },
  },
  {
    label: "BQ",
    title: "引用块",
    isActive: (editor) => editor.isActive("blockquote"),
    isDisabled: (editor) => !editor.can().chain().focus().toggleBlockquote().run(),
    run: (editor) => {
      editor.chain().focus().toggleBlockquote().run()
    },
  },
  {
    label: "HR",
    title: "水平线",
    isDisabled: (editor) => !editor.can().chain().focus().setHorizontalRule().run(),
    run: (editor) => {
      editor.chain().focus().setHorizontalRule().run()
    },
  },
  {
    label: "Undo",
    title: "撤销",
    isDisabled: (editor) => !editor.can().chain().focus().undo().run(),
    run: (editor) => {
      editor.chain().focus().undo().run()
    },
  },
  {
    label: "Redo",
    title: "重做",
    isDisabled: (editor) => !editor.can().chain().focus().redo().run(),
    run: (editor) => {
      editor.chain().focus().redo().run()
    },
  },
]

export function EditorToolbar({ editor }: EditorToolbarProps) {
  if (!editor) {
    return null
  }

  return (
    <div className="flex flex-wrap items-center gap-1 border-b border-[hsl(var(--border))] bg-muted/50 px-3 py-2">
      {ACTIONS.map((action) => {
        const isActive = action.isActive?.(editor) ?? false
        const isDisabled = !editor.isEditable || (action.isDisabled?.(editor) ?? false)

        return (
          <button
            key={action.title}
            type="button"
            title={action.title}
            aria-label={action.title}
            disabled={isDisabled}
            onClick={() => action.run(editor)}
            className={[
              "inline-flex h-8 min-w-8 items-center justify-center rounded-md border px-2 text-[11px] font-medium transition-colors",
              isActive
                ? "border-[hsl(var(--studio-primary))] bg-[hsl(var(--studio-primary))/0.16] text-[hsl(var(--foreground))]"
                : "border-[hsl(var(--border))] bg-[hsl(var(--background))/0.7] text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]",
              isDisabled ? "cursor-not-allowed opacity-40" : "",
            ].join(" ")}
          >
            {action.label}
          </button>
        )
      })}
    </div>
  )
}
