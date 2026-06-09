import chatRouteBridgeSource from "../../layout/ChatRouteBridge.tsx?raw"
import skillCreatorPanelSource from "../../layout/SkillCreatorPanel.tsx?raw"
import chatOnlyLayoutSource from "../../../layouts/ChatOnlyLayout.tsx?raw"
import chatPreviewLayoutSource from "../../../layouts/ChatPreviewLayout.tsx?raw"
import defaultLayoutSource from "../../../layouts/DefaultLayout.tsx?raw"
import skillEditorLayoutSource from "../../../layouts/SkillEditorLayout.tsx?raw"
import skillCreatorWorkspaceSource from "../../../pages/SkillCreatorPage.tsx?raw"

export type StudioLayoutTypeId = "default" | "skill-editor" | "chat-preview" | "chat-only"

export type StudioLayoutTypeDefinition = {
  id: string
  name: string
  summary: string
  routeBehavior: string
  content: string[]
  sourceSections: Array<{
    label: string
    file: string
    code: string
  }>
}

export const STUDIO_LAYOUT_TYPES: StudioLayoutTypeDefinition[] = [
  {
    id: "default",
    name: "默认会话",
    summary: "面向通用协作的聊天工作区，进入 Solution 会话后直接承载标准对话界面。",
    routeBehavior: "SolutionShell -> DefaultLayout -> ChatRouteBridge",
    content: ["会话列表与当前对话", "消息输入与工具执行流", "文件预览、任务和运行状态面板"],
    sourceSections: [
      {
        label: "布局入口",
        file: "web/apps/web/src/layouts/DefaultLayout.tsx",
        code: defaultLayoutSource,
      },
      {
        label: "会话工作区",
        file: "web/apps/web/src/components/layout/ChatRouteBridge.tsx",
        code: chatRouteBridgeSource,
      },
    ],
  },
  {
    id: "skill-editor",
    name: "技能编辑器",
    summary: "面向技能生产的三栏工作区，把资料、流程视图和协作聊天放在同一个编辑场景中。",
    routeBehavior: "SolutionShell -> SkillEditorLayout -> SkillCreatorWorkspace",
    content: ["左侧资源和历史技能", "中间技能文档、流程图和详情视图", "右侧协作聊天和初始化消息"],
    sourceSections: [
      {
        label: "布局入口",
        file: "web/apps/web/src/layouts/SkillEditorLayout.tsx",
        code: skillEditorLayoutSource,
      },
      {
        label: "工作区",
        file: "web/apps/web/src/pages/SkillCreatorPage.tsx",
        code: skillCreatorWorkspaceSource,
      },
      {
        label: "编辑面板",
        file: "web/apps/web/src/components/layout/SkillCreatorPanel.tsx",
        code: skillCreatorPanelSource,
      },
    ],
  },
  {
    id: "chat-preview",
    name: "对话 + 预览",
    summary: "面向带固定业务页面的协作场景，左侧对话，右侧展示 preview 配置的页面。",
    routeBehavior: "SolutionShell -> ChatPreviewLayout",
    content: ["左侧业务对话", "右侧固定预览页面", "刷新和新标签页打开"],
    sourceSections: [
      {
        label: "布局入口",
        file: "web/apps/web/src/layouts/ChatPreviewLayout.tsx",
        code: chatPreviewLayoutSource,
      },
    ],
  },
  {
    id: "chat-only",
    name: "纯对话",
    summary: "面向无需辅助面板的轻量协作场景，只保留中间对话区域。",
    routeBehavior: "SolutionShell -> ChatOnlyLayout",
    content: ["业务对话", "消息输入与工具执行流"],
    sourceSections: [
      {
        label: "布局入口",
        file: "web/apps/web/src/layouts/ChatOnlyLayout.tsx",
        code: chatOnlyLayoutSource,
      },
    ],
  },
]

export function getStudioLayoutType(id: string): StudioLayoutTypeDefinition {
  return STUDIO_LAYOUT_TYPES.find((item) => item.id === id) ?? STUDIO_LAYOUT_TYPES[0]
}

export function getSupportedStudioLayoutType(id: string | null | undefined): StudioLayoutTypeId {
  const normalized = (id ?? "").trim()
  if (normalized === "skill-editor") return "skill-editor"
  if (normalized === "chat-preview") return "chat-preview"
  if (normalized === "chat-only") return "chat-only"
  return "default"
}
