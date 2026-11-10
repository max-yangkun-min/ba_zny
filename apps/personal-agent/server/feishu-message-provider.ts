import { FeishuMessageConverter, type FeishuApiMessage, type FeishuDataProvider, type FeishuMessageEvent } from 'feishu-message-for-llm';
import type { FeishuBotOperationResult, FeishuBotPlatformResult, FeishuBotReferenceScope, FeishuDocumentType } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';
import type { BotInput } from './feishu-bots.js';
import type { Attachment } from '../shared/types.js';

class UnavailableContent extends Error {}

export function botData<T>(response: FeishuBotOperationResult<T>, scope: FeishuBotReferenceScope): T {
  if (response.reference_scope.connection_id !== scope.connection_id || response.reference_scope.app_id !== scope.app_id) throw new Error('机器人返回了其他连接的数据');
  if (!response.ok || response.outcome !== 'success' || response.data === undefined) {
    const ErrorType = response.outcome === 'failed' && response.error?.retryable === false ? UnavailableContent : Error;
    throw new ErrorType(response.error?.message ?? '飞书操作未完成');
  }
  return response.data;
}
function platformData<T>(response: FeishuBotOperationResult<FeishuBotPlatformResult<T>>, scope: FeishuBotReferenceScope) {
  const data = botData(response, scope);
  if (data.code !== 0) throw new Error(data.msg ?? '飞书查询失败');
  return data.data;
}

export async function convertBotInput(engine: Engine, input: BotInput) {
  const sdk = engine.blade.client(input.owner).feishuBots;
  const scope = { connection_id: input.connection_id, app_id: input.app_id };
  const payload = JSON.parse(input.payload);
  const chatType = payload.chat_type as 'p2p' | 'group';
  const request = { reference_scope: scope, chat_id: input.chat_id, chat_type: chatType };
  let sourceFailure: unknown;
  const unavailable: string[] = [];
  const unavailableSources = new Set<string>();
  const resourceFailures = new Map<string, boolean>();
  const requiredSource = async <T>(messageId: string, operation: string, read: () => Promise<T>): Promise<T> => {
    try { return await read(); }
    catch (error) {
      if (error instanceof UnavailableContent) { unavailable.push(error.message); unavailableSources.add(`${messageId}:${operation}`); }
      else sourceFailure = error;
      throw error;
    }
  };
  const provider: FeishuDataProvider = {
    async getUserInfo(userId) {
      const result = platformData(await sdk.getUserInfo(input.connection_id, { reference_scope: scope, user_id: userId }), scope);
      return { name: result.user.name ?? userId };
    },
    async getChatInfo(chatId) {
      const chat = platformData(await sdk.getChatInfo(input.connection_id, { reference_scope: scope, chat_id: chatId }), scope);
      return { name: chat.name ?? chatId };
    },
    async getMessage(messageId) {
      return requiredSource(messageId, 'getMessage', async () => {
        const page = platformData(await sdk.getMessage(input.connection_id, { ...request, message_id: messageId }), scope);
        const message = page.items.find(item => item.message_id === messageId);
        if (!message?.body || !message.sender || !message.chat_id || !message.msg_type) throw new Error('飞书原始消息不完整');
        return message as FeishuApiMessage;
      });
    },
    async getMergeForwardMessages(messageId) {
      return requiredSource(messageId, 'getMergeForwardMessages', async () => {
        const page = platformData(await sdk.getForwardedMessages(input.connection_id, { ...request, message_id: messageId }), scope);
        return page.items.filter(item => item.message_id !== messageId) as FeishuApiMessage[];
      });
    },
    async getDocMeta(token, type) {
      try {
        const office = await engine.blade.client(input.owner).connectors.authorization('connector.builtin.feishu');
        const officeScope = office.reference_scope;
        if (!office.connection_id || !officeScope?.app_id || officeScope.connection_id !== office.connection_id || office.connection_id === input.connection_id || office.enabled === false) throw new Error('尚无可用的飞书办公连接，保留原文档链接');
        const referenceScope = { connection_id: officeScope.connection_id, app_id: officeScope.app_id };
        const docTypes: Record<string, FeishuDocumentType> = { docs: 'doc', doc: 'doc', docx: 'docx', sheets: 'sheet', sheet: 'sheet', base: 'bitable', bitable: 'bitable', mindnotes: 'mindnote', mindnote: 'mindnote', wiki: 'wiki', slides: 'slides', file: 'file' };
        if (!docTypes[type]) throw new Error('不支持此文档类型，保留原文档链接');
        const metadata = platformData(await sdk.getDocumentMetadata(office.connection_id, { type: docTypes[type], token, reference_scope: referenceScope }), referenceScope);
        const title = metadata.node?.title ?? metadata.metas?.find(item => item.doc_token === token)?.title;
        if (!title) throw new Error('无法读取文档标题，保留原文档链接');
        return { title };
      } catch (error) {
        unavailable.push(`文档 ${token}：${error instanceof Error ? error.message : '无法读取标题，保留原文档链接'}`);
        throw error;
      }
    },
    async getChatMemberNames(chatId) {
      const members = new Map<string, string>();
      const seen = new Set<string>();
      let pageToken: string | undefined;
      do {
        const page = platformData(await sdk.listChatMembers(input.connection_id, { reference_scope: scope, chat_id: chatId, page_size: 100, page_token: pageToken }), scope);
        for (const member of page.items) if (member.name) members.set(member.member_id, member.name);
        pageToken = page.has_more ? page.page_token : undefined;
        if (pageToken && seen.has(pageToken)) throw new Error('飞书群成员分页重复');
        if (pageToken) seen.add(pageToken);
      } while (pageToken);
      return members;
    },
    async getBotName() {
      const view = await sdk.get(input.connection_id);
      if (view.connection_id !== scope.connection_id || view.app_id !== scope.app_id) throw new Error('机器人身份已变化');
      return view.label ?? input.app_id;
    },
    async listChatMessages(chatId, options) {
      const page = platformData(await sdk.getHistory(input.connection_id, { ...request, chat_id: chatId, page_token: options.pageToken }), scope);
      return { items: page.items as FeishuApiMessage[], hasMore: page.has_more === true, pageToken: page.page_token };
    },
  };
  const attachments = new Map<string, Attachment>();
  const converter = new FeishuMessageConverter({ appId: input.app_id, provider, maxFileSize: 20 * 1024 * 1024,
    resourceResolver: async resource => {
      const key = `${input.connection_id}:${resource.messageId}:${resource.type}:${resource.fileKey}`;
      try {
      const previous = engine.store.get<{file_id:string}>('SELECT file_id FROM feishu_bot_resources WHERE resource_key=? AND owner=?', key, input.owner);
      let file = previous ? engine.store.file(input.owner, previous.file_id) : undefined;
      if (!file) {
        const artifact = botData(await sdk.downloadResource(input.connection_id, { ...request, message_id: resource.messageId, file_key: resource.fileKey, type: resource.type === 'image' || resource.type === 'sticker' ? 'image' : 'file' }), scope);
        if (artifact.reference_scope.connection_id !== scope.connection_id || artifact.reference_scope.app_id !== scope.app_id) throw new Error('附件不属于此机器人');
        if (artifact.size > 20 * 1024 * 1024) throw new UnavailableContent('附件超过 20 MiB，未读取此附件');
        const response = await sdk.downloadArtifact(input.connection_id, artifact.artifact_id);
        if (!response.ok) throw new Error('附件下载失败');
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > 20 * 1024 * 1024) throw new UnavailableContent('附件超过 20 MiB，未读取此附件');
        file = await engine.store.saveFile(input.owner, (resource.fileName ?? artifact.name).replace(/[/\\\r\n\x00]/g, '_').slice(0, 200) || '附件', resource.mimeType ?? artifact.content_type, Buffer.from(bytes), input.assistant_id);
        engine.store.run('INSERT OR IGNORE INTO feishu_bot_resources(resource_key,owner,file_id) VALUES(?,?,?)', key, input.owner, file.id);
      }
      attachments.set(file.id, file);
      return { resourceRef: file.id, fileName: file.name, mimeType: file.mime, size: file.size };
      } catch (error) {
        resourceFailures.set(`${resource.messageId}:${resource.fileKey}`, error instanceof UnavailableContent);
        if (error instanceof UnavailableContent) unavailable.push(`${resource.fileName ?? resource.fileKey}：${error.message}`);
        throw error;
      }
    },
  });
  const event = payload.raw_event?.event;
  const raw = payload.raw;
  const result = event?.message && event?.sender
    ? await converter.convert(event as FeishuMessageEvent)
    : await converter.convert({ message: raw, sender: { sender_id: { open_id: payload.sender_id, user_id: '', union_id: '' }, sender_type: 'user', tenant_key: '' } } as FeishuMessageEvent);
  if (sourceFailure) throw sourceFailure;
  if ('conversionErrors' in result && Array.isArray(result.conversionErrors) && result.conversionErrors.some(error => !unavailableSources.has(`${error.messageId}:${error.operation}`))) throw new Error('飞书引用或转发内容尚未获取完整，已保留原消息等待重试');
  if (result.resourceErrors?.some(error => error.code !== 'too_large' && resourceFailures.get(`${error.messageId}:${error.fileKey}`) !== true)) throw new Error('飞书附件尚未获取完整，已保留原消息等待重试');
  for (const error of result.resourceErrors ?? []) if (error.code === 'too_large') unavailable.push(`${error.fileKey}：附件超过大小限制，未读取此附件`);
  if (!result.markdown.trim() && !attachments.size) throw new Error('飞书消息转换为空');
  return { content: result.markdown + (unavailable.length ? `\n\n以下内容未能读取，请勿视为已完整接收：\n${unavailable.join('\n')}` : ''), attachments: [...attachments.values()], metadata: { ...result.metadata, unavailable } };
}
