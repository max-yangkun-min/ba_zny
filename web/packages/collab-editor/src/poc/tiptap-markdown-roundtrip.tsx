import { useEffect, useState } from "react"
import { EditorContent, useEditor } from "@tiptap/react"
import Placeholder from "@tiptap/extension-placeholder"
import StarterKit from "@tiptap/starter-kit"
import { Markdown } from "tiptap-markdown"

const INITIAL_CONTENT = "# PoC\n\n- alpha\n- beta\n\n`inline code`\n"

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

export function TiptapMarkdownRoundtripPoc() {
  const [markdown, setMarkdown] = useState(INITIAL_CONTENT)

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit,
      Placeholder.configure({
        placeholder: "Write markdown...",
      }),
      Markdown.configure({
        html: false,
        transformCopiedText: true,
        transformPastedText: true,
      }),
    ],
    content: INITIAL_CONTENT,
    onCreate: ({ editor }) => {
      setMarkdown(getMarkdown(editor))
    },
    onUpdate: ({ editor }) => {
      setMarkdown(getMarkdown(editor))
    },
  })

  useEffect(() => {
    if (!editor) {
      return
    }

    const nextMarkdown = getMarkdown(editor)

    if (nextMarkdown !== markdown) {
      editor.commands.setContent(markdown)
    }
  }, [editor, markdown])

  return (
    <div>
      <EditorContent editor={editor} />
      <pre>{markdown}</pre>
    </div>
  )
}
