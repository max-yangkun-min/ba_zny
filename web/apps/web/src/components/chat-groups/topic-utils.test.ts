import { describe, expect, it } from "vitest"
import type { ChatGroupAsset, ChatGroupTask } from "@blade-hq/agent-client/internal"
import { buildTopicAssetTree, sortTopicTasks, topicAssetFolders } from "./topic-utils"

const asset = (path: string, is_dir = false): ChatGroupAsset => ({
  path,
  is_dir,
  size: 1,
  sha256: "sha",
  submitted_by: "owner",
  submitted_by_name: "Owner",
  session_id: null,
  message: "",
  updated_at: "2026-09-30T00:00:00Z",
})

describe("主题共享信息", () => {
  it("目录树由路径组成，保留空目录、目录优先并递归统计文件", () => {
    const items = [
      asset("z.txt"),
      asset("docs/nested/b.md"),
      asset("empty", true),
      asset("docs/a.txt"),
      asset("docs", true),
    ]
    const tree = buildTopicAssetTree(items)
    expect(tree.map((node) => node.path)).toEqual(["docs", "empty", "z.txt"])
    expect(tree[0].fileCount).toBe(2)
    expect(tree[0].children.map((node) => node.path)).toEqual(["docs/nested", "docs/a.txt"])
    expect(tree[1].children).toEqual([])
    expect(tree[1].fileCount).toBe(0)
    expect(topicAssetFolders(items)).toEqual(["docs", "docs/nested", "empty"])
  })

  it("任务进行中优先，待开始其次，已完成最后，不改查询缓存顺序", () => {
    const tasks = [
      { number: 2, status: "todo" },
      { number: 1, status: "done" },
      { number: 3, status: "doing" },
    ] as ChatGroupTask[]
    expect(sortTopicTasks(tasks).map((task) => task.number)).toEqual([3, 2, 1])
    expect(tasks.map((task) => task.number)).toEqual([2, 1, 3])
  })
})
