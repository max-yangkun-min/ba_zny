import type { BladeClient, TopicAssetRef } from "@blade-hq/agent-client"
import { composerChannels } from "../../chat/runtime/composer-channels"
import type { TopicAssetSuggestionItem, TopicAssetSuggestionError } from "../extensions/topic-asset-mention"

/** Dedicated source, intentionally independent of a generic mention registry. */
export async function getTopicAssetSuggestionItems(client: BladeClient, topicId: string | null | undefined, query: string): Promise<Array<TopicAssetSuggestionItem | TopicAssetSuggestionError>> {
  if (!topicId) return []
  try {
    const result = await client.chatGroups.listAssets(topicId)
    return result.items.filter((asset) => !asset.is_dir && asset.path.toLowerCase().includes(query.toLowerCase())).map((asset) => ({ kind: "topicAsset", topic_id: topicId, path: asset.path, name: asset.path }))
  } catch {
    return [{ kind: "topicAssetError", message: "工作空间资产暂时无法加载，请重新输入 @ 重试" }]
  }
}

/** May be called before navigating. The matching session composer consumes it once. */
export function queueTopicAssetReference(sessionId: string, ref: TopicAssetRef): void {
  composerChannels.addTopicAssetReference(sessionId, ref)
}
