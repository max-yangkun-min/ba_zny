import { FeishuMessageConverter, type FeishuApiMessage, type FeishuDataProvider, type FeishuMessageEvent, type ListChatMessagesParams, type ResourceRequest, type ConversionError, type ResourceError, type ConvertResult } from 'feishu-message-for-llm';
import { BladeApiError } from '@blade-hq/agent-client';
import type { FeishuBotOperationResult, FeishuBotPlatformResult, FeishuBotReferenceScope, FeishuDocumentType } from '@blade-hq/agent-client';
import type { Engine } from './engine.js';
import type { BotInput } from './feishu-bots.js';
import type { Attachment } from '../shared/types.js';

export class FeishuBotReadError extends Error {
  constructor(readonly details: Record<string, unknown>) {
    super(`${details.code ?? 'FEISHU_READ_FAILED'}: ${details.message ?? '飞书操作未完成'}`);
  }
}
class UnavailableContent extends FeishuBotReadError {
  constructor(details: Record<string, unknown> | string) { super(typeof details === 'string' ? { message: details } : details); }
}

export function botData<T>(response: FeishuBotOperationResult<T>, scope: FeishuBotReferenceScope): T {
  if (response.reference_scope.connection_id !== scope.connection_id || response.reference_scope.app_id !== scope.app_id) throw new Error('机器人返回了其他连接的数据');
  if (!response.ok || response.outcome !== 'success' || response.data === undefined) {
    const ErrorType = response.outcome === 'failed' && response.error?.retryable === false ? UnavailableContent : FeishuBotReadError;
    const error = response.error as (typeof response.error & { platform_diagnostic?: unknown; authorization_required?: {
      identity: string; connection_id: string; app_id: string; next_action?: string; [key: string]: unknown;
    } });
    const recovery = error?.authorization_required;
    const botRecovery = recovery?.identity === 'bot' && recovery.connection_id === scope.connection_id && recovery.app_id === scope.app_id ? recovery : undefined;
    // Report bot platform diagnostics. Office authorization cards belong to the
    // connector tools; this read path never requests permissions.
    throw new ErrorType({
      reference_scope: scope, identity: 'bot', code: error?.code, message: error?.message,
      retryable: error?.retryable, platform_code: error?.platform_code,
      platform_diagnostic: error?.platform_diagnostic, platform_request_id: error?.platform_request_id,
      trace_id: error?.trace_id, authorization_required: botRecovery,
      next_action: error?.code === 'APP_PERMISSION_MISSING'
        ? `来源机器人已接收本条消息，但本次读取缺少应用权限。请由该机器人的管理员按飞书原始诊断核验应用 ${scope.app_id} 的机器人（应用身份）权限与版本发布，再重试；可在此助理的飞书机器人设置中补权，群历史需明确选择额外申请并按企业规则审核。本工具未申请权限或发布授权卡片。`
        : '按此来源机器人的原始错误核对本次操作，未自动申请权限或发布授权卡片。',
    });
  }
  return response.data;
}
function platformData<T>(response: FeishuBotOperationResult<FeishuBotPlatformResult<T>>, scope: FeishuBotReferenceScope) {
  const data = botData(response, scope);
  if (data.code !== 0) throw new FeishuBotReadError({ reference_scope: scope, identity: 'bot', code: data.code, message: data.msg ?? '查询失败' });
  return data.data;
}

function botConverter(engine: Engine, input: Pick<BotInput, 'owner' | 'connection_id' | 'app_id' | 'chat_id' | 'payload' | 'assistant_id'>, downloadResources = true, office = false, signal?: AbortSignal) {
  const readFailureCauses: unknown[] = [];
  const base = engine.blade.client(input.owner).feishuBots;
  // Bound every office read to the conversion deadline, including library lookups.
  const sdk = signal ? new Proxy(base, { get(target, key) {
    const method = Reflect.get(target, key);
    return typeof method === 'function' ? async (...args: unknown[]) => {
      signal.throwIfAborted();
      return Reflect.apply(method, target, [...args, { signal }]);
    } : method;
  } }) : base;
  const scope = { connection_id: input.connection_id, app_id: input.app_id };
  const payload = JSON.parse(input.payload);
  const chatType = payload.chat_type as 'p2p' | 'group';
  const request = { reference_scope: scope, chat_id: input.chat_id, chat_type: chatType, identity: office ? 'user' as const : 'bot' as const };
  let sourceFailure: unknown;
  const unavailable: string[] = [];
  const unavailableSources = new Set<string>();
  const nameErrors = new Map<string, string>();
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
    async getUserInfo(userId: string) {
      try {
        const result = platformData(await sdk.getUserInfo(input.connection_id, { reference_scope: scope, user_id: userId }), scope);
        if (!result.user.name) nameErrors.set(userId, '平台未返回姓名');
        return { name: result.user.name ?? userId };
      } catch (error) { nameErrors.set(userId, engine.safeError(error)); throw error; }
    },
    async getChatInfo(chatId: string) {
      const chat = platformData(await sdk.getChatInfo(input.connection_id, { reference_scope: scope, chat_id: chatId }), scope);
      return { name: chat.name ?? chatId };
    },
    async getMessage(messageId: string) {
      return requiredSource(messageId, 'getMessage', async () => {
        const page = platformData(await sdk.getMessage(input.connection_id, { ...request, message_id: messageId }), scope);
        const message = page.items.find(item => item.message_id === messageId);
        if (!message?.body || !message.sender || !message.chat_id || !message.msg_type) throw new Error('飞书原始消息不完整');
        return message as FeishuApiMessage;
      });
    },
    async getMergeForwardMessages(messageId: string) {
      return requiredSource(messageId, 'getMergeForwardMessages', async () => {
        const page = platformData(await sdk.getForwardedMessages(input.connection_id, { ...request, message_id: messageId }), scope);
        return page.items.filter(item => item.message_id !== messageId) as FeishuApiMessage[];
      });
    },
    async getDocMeta(token: string, type: string) {
      try {
        const officeView = await engine.blade.client(input.owner).connectors.authorization('connector.builtin.feishu', { signal });
        const officeScope = officeView.reference_scope;
        if (!officeView.connection_id || !officeScope?.app_id || officeScope.connection_id !== officeView.connection_id || (!office && officeView.connection_id === input.connection_id) || officeView.enabled === false) throw new Error('尚无可用的飞书办公连接，保留原文档链接');
        const referenceScope = { connection_id: officeScope.connection_id, app_id: officeScope.app_id };
        const docTypes: Record<string, FeishuDocumentType> = { docs: 'doc', doc: 'doc', docx: 'docx', sheets: 'sheet', sheet: 'sheet', base: 'bitable', bitable: 'bitable', mindnotes: 'mindnote', mindnote: 'mindnote', wiki: 'wiki', slides: 'slides', file: 'file' };
        if (!docTypes[type]) throw new Error('不支持此文档类型，保留原文档链接');
        const metadata = platformData(await sdk.getDocumentMetadata(officeView.connection_id, { type: docTypes[type], token, reference_scope: referenceScope }), referenceScope);
        const title = metadata.node?.title ?? metadata.metas?.find(item => item.doc_token === token)?.title;
        if (!title) throw new Error('无法读取文档标题，保留原文档链接');
        return { title };
      } catch (error) {
        unavailable.push(`文档 ${token}：${error instanceof Error ? error.message : '无法读取标题，保留原文档链接'}`);
        throw error;
      }
    },
    async getChatMemberNames(chatId: string) {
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
    async listChatMessages(chatId: string, options: ListChatMessagesParams) {
      const page = platformData(await sdk.getHistory(input.connection_id, { ...request, chat_id: chatId, page_token: options.pageToken }), scope);
      return { items: page.items as FeishuApiMessage[], hasMore: page.has_more === true, pageToken: page.page_token };
    },
  };
  const conversionProvider = office ? new Proxy(provider, { get(target, key) {
    const method = Reflect.get(target, key);
    return typeof method === 'function' ? async (...args: unknown[]) => {
      try { return await Reflect.apply(method, target, args); }
      catch (error) { readFailureCauses.push(error); throw error; }
    } : method;
  } }) : provider;
  const attachments = new Map<string, Attachment>();
  const converter = new FeishuMessageConverter({ appId: input.app_id, provider: conversionProvider, downloadResources, maxFileSize: 20 * 1024 * 1024,
    resourceResolver: async (resource: ResourceRequest) => {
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
  const check = (results: Awaited<ReturnType<FeishuMessageConverter['convert']>>[]) => {
    if (sourceFailure) throw sourceFailure;
    if (results.some(result => result.conversionErrors?.some((error: ConversionError) => !unavailableSources.has(`${error.messageId}:${error.operation}`)))) throw new Error('飞书引用或转发内容尚未获取完整，已保留原消息等待重试');
    if (results.some(result => result.resourceErrors?.some((error: ResourceError) => error.code !== 'too_large' && resourceFailures.get(`${error.messageId}:${error.fileKey}`) !== true))) throw new Error('飞书附件尚未获取完整，已保留原消息等待重试');
  };
  return { converter, provider, attachments, unavailable, check, payload, nameErrors, readFailureCauses };
}

export async function convertBotInput(engine: Engine, input: BotInput) {
  const { converter, provider, attachments, unavailable, check, payload, nameErrors } = botConverter(engine, input);
  const event = payload.raw_event?.event;
  const raw = payload.raw;
  const result = event?.message && event?.sender
    ? await converter.convert(event as FeishuMessageEvent)
    : await converter.convert({ message: raw, sender: { sender_id: { open_id: payload.sender_id, user_id: '', union_id: '' }, sender_type: 'user', tenant_key: '' } } as FeishuMessageEvent);
  check([result]);
  for (const error of result.resourceErrors ?? []) if (error.code === 'too_large') unavailable.push(`${error.fileKey}：附件超过大小限制，未读取此附件`);
  if (!result.markdown.trim() && !attachments.size) throw new Error('飞书消息转换为空');
  // The converter emits sender names, but does not resolve the source chat name.
  // A name lookup failure must not block delivery or invent a successful lookup.
  let chatName: string | undefined, chatNameError: string | undefined;
  if (payload.chat_type === 'group') {
    try {
      const name = (await provider.getChatInfo(input.chat_id)).name;
      if (name === input.chat_id) chatNameError = '平台未返回群名';
      else chatName = name;
    }
    catch (error) { chatNameError = engine.safeError(error); }
  }
  return { content: result.markdown + (unavailable.length ? `\n\n以下内容未能读取，请勿视为已完整接收：\n${unavailable.join('\n')}` : ''), attachments: [...attachments.values()], metadata: { ...result.metadata, chatName, chatNameError, senderNameError: nameErrors.get(result.metadata.senderId), unavailable } };
}

export async function readBotSourceHistory(engine: Engine, input: BotInput, pageToken?: string) {
  const { converter, unavailable, check, payload } = botConverter(engine, input, false);
  const page = await converter.fetchChatHistory(input.chat_id, { chatType: payload.chat_type, pageToken });
  check(page.messages);
  return {
    reference_scope: { connection_id: input.connection_id, app_id: input.app_id },
    sourceInputId: input.id, chatId: input.chat_id, chatType: payload.chat_type,
    timeZone: input.time_zone, returnedCount: page.messages.length,
    firstMessageCreateTime: page.messages[0]?.metadata.createTime ?? null,
    lastMessageCreateTime: page.messages.at(-1)?.metadata.createTime ?? null,
    messages: page.messages.map((message: ConvertResult) => ({ content: message.markdown, metadata: message.metadata, conversionErrors: message.conversionErrors ?? [] })),
    hasMore: page.hasMore, nextPageToken: page.nextPageToken, unavailable,
    coverage: '仅为本次接口返回的一页，按消息时间升序；不代表完整群历史。附件未下载，未读取的内容不能作为已读正文。继续读取时沿用 nextPageToken。',
  };
}


/** Personal API items use the same provider and converter as bot receive events.
 * Any incomplete conversion keeps SW's original content rather than losing text.
 */
export function recordPersonalConversionFailure(errors: unknown[]) {
  let reason = 'other';
  for (const error of errors) {
    if (error === 'oversized') { reason = 'oversized'; break; }
    if (error instanceof Error && error.message === 'FEISHU_CONVERSION_TIMEOUT') { reason = 'timeout'; break; }
    const status = error instanceof BladeApiError ? error.status : undefined;
    if (status === 403 || status === 404 || status === 429 || status === 503) {
      reason = `http_${status}`;
      break;
    }
  }
  console.warn('PA 飞书个人消息转换未完成', { reason });
}

export async function convertPersonalMessage(engine: Engine, owner: string, item: {
  content?: string; raw?: unknown; raw_omitted?: string; message_id?: string; chat_id?: string; chat_type?: string;
  reference_scope?: { connection_id: string; app_id: string }; conversionErrors?: unknown[];
}, timeoutMs = 3000): Promise<{ content: string; conversionErrors: unknown[] }> {
  const fallback = item.content ?? '';
  const errors = [...(item.conversionErrors ?? [])];
  if (!item.raw || item.raw_omitted) {
    recordPersonalConversionFailure([item.raw_omitted === 'too_large' ? 'oversized' : 'other']);
    return { content: fallback, conversionErrors: [...errors, item.raw_omitted === 'too_large' ? 'RAW_MESSAGE_TOO_LARGE' : 'RAW_MESSAGE_UNAVAILABLE'] };
  }
  let readFailureCauses: unknown[] = [];
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const scope = item.reference_scope;
    const raw = item.raw as FeishuApiMessage;
    if (!scope?.connection_id || !scope.app_id || !raw.body?.content || !raw.sender || raw.message_id !== item.message_id || raw.chat_id !== item.chat_id) throw new Error('RAW_MESSAGE_INVALID');
    const work = async () => {
      const state = botConverter(engine, { owner, ...scope, chat_id: item.chat_id!, assistant_id: '', payload: JSON.stringify(item) }, false, true, controller.signal);
      readFailureCauses = state.readFailureCauses;
      const converted = await state.converter.convertApiMessage(raw, { chatType: item.chat_type === 'group' ? 'group' : 'p2p' });
      state.check([converted]);
      if (!converted.bodyMarkdown.trim() || state.unavailable.length || state.nameErrors.size || readFailureCauses.length) throw new Error([...state.unavailable, ...state.nameErrors.values(), ...readFailureCauses.map(error => engine.safeError(error))].join('; ') || 'EMPTY_CONVERSION');
      return converted.markdown;
    };
    const content = await Promise.race([work(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error('FEISHU_CONVERSION_TIMEOUT')); controller.abort(); }, timeoutMs);
    })]);
    return { content, conversionErrors: errors };
  } catch (error) {
    recordPersonalConversionFailure([error, ...readFailureCauses]);
    return { content: fallback, conversionErrors: [...errors, engine.safeError(error)] };
  }
  finally { clearTimeout(timer); controller.abort(); }
}
