import { beforeEach, describe, expect, it } from "vitest"
import { useEditorStore } from "./editor-store"

describe("rich text normalization", () => {
  beforeEach(() => {
    useEditorStore.setState({ openedFiles: {}, activeFile: null })
  })

  it("keeps source content and baseline aligned when an unchanged file is normalized", () => {
    const store = useEditorStore.getState()
    store.openFile("session", "notes.md", "# Notes\n\n")
    store.syncFileContent("session", "notes.md", "# Notes\n\n")

    store.applyNormalizedContent("session", "notes.md", "# Notes\n\n", "# Notes")

    expect(store.getFile("session", "notes.md")).toMatchObject({
      content: "# Notes",
      baseline: "# Notes",
      isDirty: false,
    })
  })

  it("does not replace the saved baseline when normalizing unsaved edits", () => {
    const store = useEditorStore.getState()
    store.openFile("session", "notes.md", "# Saved")
    store.syncFileContent("session", "notes.md", "# Saved")
    store.updateContent("session", "notes.md", "# Edited\n\n")

    store.applyNormalizedContent("session", "notes.md", "# Edited\n\n", "# Edited")

    expect(store.getFile("session", "notes.md")).toMatchObject({
      content: "# Edited",
      baseline: "# Saved",
      isDirty: true,
    })
  })

  it("ignores delayed normalization of a file that has since refreshed", () => {
    const store = useEditorStore.getState()
    store.openFile("session", "notes.md", "# Old\n\n")
    store.syncFileContent("session", "notes.md", "# New")

    store.applyNormalizedContent("session", "notes.md", "# Old\n\n", "# Old")

    expect(store.getFile("session", "notes.md")).toMatchObject({
      content: "# New",
      baseline: "# New",
      isDirty: false,
    })
  })
})
