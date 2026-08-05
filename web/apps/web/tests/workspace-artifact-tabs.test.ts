import { revealWorkspaceArtifact } from "../src/agent/lib/artifact-reveal"
import {
  isUserReadableFile,
  toSessionRelativeFilePath,
} from "../src/agent/lib/session-file-preview"
import { useUiStore } from "../src/agent/stores/ui-store"
import { beforeEach, describe, expect, it } from "vitest"

const SESSION_ID = "sess-1"
const WORKSPACE_ROOT = `/root/智能助手工作空间/${SESSION_ID}`

function fileTarget(key: string, content: string) {
  return { type: "markdown" as const, content, title: key.split("/").pop(), key }
}

beforeEach(() => {
  useUiStore.setState({
    artifacts: [],
    activeArtifactIndex: -1,
    previewUnreadArtifactKeys: [],
    rightPanelUnreadTabs: [],
    rightPanelCollapsed: false,
    rightPanelAutoJump: true,
  })
})

describe("workspace file path normalization", () => {
  it("maps an absolute workspace path to its relative form", () => {
    expect(toSessionRelativeFilePath(SESSION_ID, `${WORKSPACE_ROOT}/output/report.md`)).toBe(
      "output/report.md",
    )
  })

  it("leaves relative paths untouched and strips the ./ prefix", () => {
    expect(toSessionRelativeFilePath(SESSION_ID, "output/report.md")).toBe("output/report.md")
    expect(toSessionRelativeFilePath(SESSION_ID, "./output/report.md")).toBe("output/report.md")
  })

  it("keeps paths outside the workspace absolute", () => {
    expect(toSessionRelativeFilePath(SESSION_ID, "/tmp/other.md")).toBe("/tmp/other.md")
  })

  it("opens one tab for the same file addressed by both path forms", () => {
    const relPath = "output/report.md"
    revealWorkspaceArtifact(fileTarget(relPath, "第一版"), relPath)
    revealWorkspaceArtifact(
      fileTarget(toSessionRelativeFilePath(SESSION_ID, `${WORKSPACE_ROOT}/${relPath}`), "第二版"),
      toSessionRelativeFilePath(SESSION_ID, `${WORKSPACE_ROOT}/${relPath}`),
    )

    expect(useUiStore.getState().artifacts).toHaveLength(1)
    expect(useUiStore.getState().artifacts[0].content).toBe("第二版")
  })
})

describe("auto-opened file tabs", () => {
  it("treats documents, tables, web pages and media as user readable", () => {
    for (const path of [
      "report.md",
      "notes.txt",
      "index.html",
      "合同.docx",
      "data.csv",
      "sheet.xlsx",
      "deck.pptx",
      "deck.pptm",
      "chart.png",
      "demo.mp4",
    ]) {
      expect(isUserReadableFile(path), path).toBe(true)
    }
  })

  it("treats code and config files as not user readable", () => {
    for (const path of [
      "src/main.py",
      "src/app.tsx",
      "package.json",
      "config.yaml",
      "run.sh",
      "styles.css",
      "Dockerfile",
    ]) {
      expect(isUserReadableFile(path), path).toBe(false)
    }
  })

  it("auto-opens a tab for a readable file", () => {
    revealWorkspaceArtifact(fileTarget("output/report.md", "内容"), "output/report.md")

    expect(useUiStore.getState().artifacts).toHaveLength(1)
    expect(useUiStore.getState().activeRightTab).toBe("preview")
  })

  it("does not open a tab for a code file", () => {
    revealWorkspaceArtifact(fileTarget("src/main.py", "print(1)"), "src/main.py")

    expect(useUiStore.getState().artifacts).toHaveLength(0)
    expect(useUiStore.getState().rightPanelUnreadTabs).toHaveLength(0)
  })

  it("refreshes an already opened code file without stealing focus", () => {
    useUiStore.setState({
      artifacts: [fileTarget("src/main.py", "print(1)"), fileTarget("output/report.md", "内容")],
      activeArtifactIndex: 1,
    })

    revealWorkspaceArtifact(fileTarget("src/main.py", "print(2)"), "src/main.py")

    const state = useUiStore.getState()
    expect(state.artifacts).toHaveLength(2)
    expect(state.artifacts[0].content).toBe("print(2)")
    expect(state.activeArtifactIndex).toBe(1)
  })
})
