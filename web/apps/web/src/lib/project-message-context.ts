import type { MessageContent, MessageContentPart } from "@blade-hq/agent-kit/react"

export interface ProjectMessageContext {
  name?: string | null
  description?: string | null
  gitea_repo?: string | null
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
  const repo = normalizeText(project?.gitea_repo)
  const projectContext = [
    ...(projectId ? [`项目 ID：${projectId}`] : []),
    `项目名称：${name}`,
    `项目描述：${description}`,
    ...(repo ? [`Gitea 仓库：${repo}`] : []),
  ].join("\n")

  const prefixPart: MessageContentPart = { type: "text", text: projectContext }
  if (typeof content === "string") {
    const text = content.trim()
    return text ? `${projectContext}\n\n${text}` : projectContext
  }
  return content.length > 0 ? [prefixPart, ...content] : [prefixPart]
}
