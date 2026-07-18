import type { MessageContent, MessageContentPart } from "@blade-hq/agent-kit/react"

export interface ProjectMessageContext {
  id?: number | null
  name?: string | null
  description?: string | null
}

function normalizeText(value?: string | null) {
  return (value ?? "").trim()
}

export function prependProjectContextToMessage(
  content: MessageContent,
  project: ProjectMessageContext | null,
  projectId?: string,
): MessageContent {
  const name = normalizeText(project?.name)
  const description = normalizeText(project?.description)
  const projectContext = [
    ...(projectId ? [`项目 ID：${projectId}`] : []),
    `项目名称：${name}`,
    `项目描述：${description}`,
    ...(project?.id ? [`本地代码源：file:///root/projects/.repos/p-${project.id}.git`] : []),
  ].join("\n")

  const prefixPart: MessageContentPart = { type: "text", text: projectContext }
  if (typeof content === "string") {
    const text = content.trim()
    return text ? `${projectContext}\n\n${text}` : projectContext
  }
  return content.length > 0 ? [prefixPart, ...content] : [prefixPart]
}
