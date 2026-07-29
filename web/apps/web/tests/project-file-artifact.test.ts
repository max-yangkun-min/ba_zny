import { useUiStore } from "../src/agent/stores/ui-store"
import { buildProjectFileArtifact } from "../src/components/layout/project-file-artifact"
import { beforeEach, describe, expect, it } from "vitest"

describe("streaming project file artifacts", () => {
  beforeEach(() => {
    useUiStore.setState({
      artifacts: [],
      activeArtifactIndex: -1,
      previewUnreadArtifactKeys: [],
      rightPanelUnreadTabs: [],
    })
  })

  it("keeps the streaming HTML preview in memory until the file is persisted", () => {
    const target = buildProjectFileArtifact(
      "src/index.html",
      "<!doctype html><title>Streaming</title>",
      1,
    )

    expect(target.key).toBe("src/index.html")
    expect(target.servePath).toBeUndefined()
  })

  it("replaces the provisional tab when the persisted session artifact arrives", () => {
    useUiStore.getState().pushArtifact(
      buildProjectFileArtifact(
        "index.html",
        "<!doctype html><title>Streaming</title>",
        1,
      ),
    )

    useUiStore.getState().pushArtifact({
      type: "html",
      content: "<!doctype html><title>Persisted</title>",
      title: "index.html",
      key: "index.html",
      servePath: "index.html",
      revision: 2,
    })

    expect(useUiStore.getState().artifacts).toHaveLength(1)
    expect(useUiStore.getState().artifacts[0]).toMatchObject({
      key: "index.html",
      servePath: "index.html",
      content: "<!doctype html><title>Persisted</title>",
    })
  })
})
