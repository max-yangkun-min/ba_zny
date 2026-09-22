import { revealWorkspaceArtifact } from "../src/agent/lib/artifact-reveal"
import {
  isUserReadableFile,
  toSessionRelativeFilePath,
} from "../src/agent/lib/session-file-preview"
import { setSessionWorkspaceRootAccessor } from "../src/agent/lib/session-workspace-root"
import { buildToolUiPreviewTarget } from "../src/agent/lib/ui-meta"
import { useUiStore } from "../src/agent/stores/ui-store"
import { beforeEach, describe, expect, it } from "vitest"

const SESSION_ID = "sess-1"
const WORKSPACE_ROOT = `/root/智能助手工作空间/${SESSION_ID}`

function fileTarget(key: string, content: string) {
  return { type: "markdown" as const, content, title: key.split("/").pop(), key }
}

/** 模拟 session-store 把后端给的工作目录注入进来。传 null 表示它还没到达前端。 */
function withWorkspaceRoot(root: string | null) {
  setSessionWorkspaceRootAccessor(() => root)
}

beforeEach(() => {
  withWorkspaceRoot(null)
  useUiStore.setState({
    artifacts: [],
    activeArtifactIndex: -1,
    previewUnreadArtifactKeys: [],
    rightPanelUnreadTabs: [],
    rightPanelCollapsed: false,
    rightPanelAutoJump: true,
    filePreviewVisible: true,
    activeRightTab: "preview",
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

  it("normalizes dot segments before checking workspace boundaries", () => {
    withWorkspaceRoot(WORKSPACE_ROOT)
    for (const path of ["./output//draft/../report.md", `${WORKSPACE_ROOT}/output/./report.md`]) {
      expect(toSessionRelativeFilePath(SESSION_ID, path)).toBe("output/report.md")
    }
    expect(toSessionRelativeFilePath(SESSION_ID, "../other/report.md")).toBe(
      "/root/智能助手工作空间/other/report.md",
    )
  })

  it("keeps paths outside the workspace absolute", () => {
    expect(toSessionRelativeFilePath(SESSION_ID, "/tmp/other.md")).toBe("/tmp/other.md")
  })

  // 提示词写给智能体的工作目录本来就是 $HOME/… 形态，它照抄回来的路径最常见的
  // 就是这两种；它们不以 / 开头，曾被当成相对路径原样保留，于是各开一个页签。
  it("expands $HOME and ~ before matching the workspace", () => {
    expect(toSessionRelativeFilePath(SESSION_ID, `$HOME/智能助手工作空间/${SESSION_ID}/a.md`)).toBe(
      "a.md",
    )
    expect(toSessionRelativeFilePath(SESSION_ID, `~/智能助手工作空间/${SESSION_ID}/a.md`)).toBe(
      "a.md",
    )
    expect(
      toSessionRelativeFilePath(SESSION_ID, `\${HOME}/智能助手工作空间/${SESSION_ID}/a.md`),
    ).toBe("a.md")
  })

  // daemon 会话的目录由用户自己选、项目会话的目录用业务名称，两者都不含 session id。
  it("uses the real workspace root when the path has no session id in it", () => {
    withWorkspaceRoot("/Users/me/我的项目")
    expect(toSessionRelativeFilePath(SESSION_ID, "/Users/me/我的项目/output/report.md")).toBe(
      "output/report.md",
    )
    expect(toSessionRelativeFilePath(SESSION_ID, "/Users/me/别的地方/x.md")).toBe(
      "/Users/me/别的地方/x.md",
    )
  })

  it("matches a $HOME-style workspace root against an absolute path", () => {
    withWorkspaceRoot(`$HOME/智能助手工作空间/${SESSION_ID}`)
    expect(toSessionRelativeFilePath(SESSION_ID, `${WORKSPACE_ROOT}/output/report.md`)).toBe(
      "output/report.md",
    )
  })

  it("opens one tab for the same file addressed by every path form", () => {
    const relPath = "output/report.md"
    const forms = [
      relPath,
      `./${relPath}`,
      `${WORKSPACE_ROOT}/${relPath}`,
      `$HOME/智能助手工作空间/${SESSION_ID}/${relPath}`,
      `~/智能助手工作空间/${SESSION_ID}/${relPath}`,
    ]
    forms.forEach((form, index) => {
      const key = toSessionRelativeFilePath(SESSION_ID, form)
      revealWorkspaceArtifact(fileTarget(key, `第 ${index + 1} 版`), key)
    })

    expect(useUiStore.getState().artifacts).toHaveLength(1)
    expect(useUiStore.getState().artifacts[0].content).toBe(`第 ${forms.length} 版`)
  })
})

describe("Blade UI and file artifacts share file identity", () => {
  it.each([true, false])("keeps one tab whether UI arrives first: %s", (uiFirst) => {
    withWorkspaceRoot(WORKSPACE_ROOT)
    const path = "output/report.html"
    const file = { type: "html" as const, key: path, title: "report.html", content: "<p>file</p>" }
    const showUi = (sourcePath: string, call: string) => {
      const target = buildToolUiPreviewTarget({
        target: "preview", height: 240, sourcePath,
      }, call, SESSION_ID)
      expect(target).not.toBeNull()
      if (target) useUiStore.getState().pushArtifact(target, "system")
    }
    if (!uiFirst) revealWorkspaceArtifact(file, path)
    showUi(`${WORKSPACE_ROOT}/${path}`, "call-1")
    if (uiFirst) revealWorkspaceArtifact(file, path)
    for (const form of [path, `./${path}`, "output/draft/../report.html", `~/智能助手工作空间/${SESSION_ID}/${path}`]) {
      showUi(form, `call-${form}`)
    }
    expect(useUiStore.getState().artifacts).toHaveLength(1)
    expect(useUiStore.getState().artifacts[0].key).toBe(path)

    showUi(`${WORKSPACE_ROOT}/other/report.html`, "other")
    expect(useUiStore.getState().artifacts).toHaveLength(2)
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
