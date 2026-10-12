import type { FastifyInstance } from 'fastify';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import type { Engine } from './engine.js';
import type { Attachment } from '../shared/types.js';
import type { ConversationRow } from './store.js';

const requestId = z.string().min(8).max(160).describe('本次动作唯一 ID，重试原动作时复用同一 ID 和参数');
const forwardedFiles = z.array(z.uuid()).max(10).optional().describe('转交给执行对话的用户附件 fileId 数组，执行前自动上传到该对话');
const attachment = z.object({
  name: z.string().min(1).max(200),
  mime: z.string().max(100).optional(),
  path: z.string().min(1).max(2048).optional().describe('当前执行对话的 BA 工作空间文件路径'),
  fileId: z.uuid().optional().describe('此前由本应用上传的文件 ID'),
  content: z.string().max(1024 * 1024).optional().describe('直接附上短文本文件内容'),
}).refine(a => [a.path, a.fileId, a.content].filter(v => v !== undefined).length === 1, 'path / fileId / content 必须且只能提供一项');
const message = z.object({ content: z.string().max(64000).default(''), attachments: z.array(attachment).max(10).default([]) });
// Accept IM-style text/file elements too. This is the shape agents naturally
// emit for a list of bubbles, and BA otherwise hides validation errors behind
// the generic "插件暂时不可用" message before tools/call reaches us.
const messageItem = z.union([z.string().min(1).max(64000), attachment, message]);
export const mimeFor = (name: string) => ({ html: 'text/html', htm: 'text/html', md: 'text/markdown', txt: 'text/plain', json: 'application/json', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', csv: 'text/csv' }[name.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream');
export function registerMcp(app: FastifyInstance, engine: Engine) {
  const inFlight = new Map<string, Promise<Record<string, unknown>>>();
  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/api/mcp', bodyLimit: 2 * 1024 * 1024, handler: async (request, reply) => {
    const authorization = request.headers.authorization;
    const conversation = authorization?.startsWith('Bearer ') ? engine.store.capability(authorization.slice(7)) : undefined;
    if (!conversation) return reply.code(401).send({ error: 'unauthorized' });
    if (request.headers.origin) return reply.code(403).send({ error: 'MCP 仅供后端工具调用' });
    if (request.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();
    const server = new McpServer({ name: 'personal-assistant', version: '0.1.0' });
    const tools: Record<string, RegisteredTool> = {};
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const guard = () => {
      if (!engine.store.conversation(conversation.id)) throw new Error('助手已重置，旧会话不能继续操作');
      if (conversation.task_id) {
        const task = engine.store.task(conversation.owner, conversation.task_id);
        if (!task || task.status === 'stopped' || task.status === 'stopping') throw new Error('任务已停止，不能继续发布');
      }
    };
    const execute = async (name: string, input: { requestId: string }, action: () => Promise<() => Record<string, unknown>> | (() => Record<string, unknown>)): Promise<Record<string, unknown>> => {
      guard();
      const digest = createHash('sha256').update(JSON.stringify({ name, input })).digest('hex');
      const cached = engine.store.get<{ digest: string; result: string }>('SELECT digest,result FROM tool_receipts WHERE conversation_id=? AND request_id=?', conversation.id, input.requestId);
      if (cached) { if (cached.digest !== digest) throw new Error('requestId 已用于另一动作'); return JSON.parse(cached.result); }
      const key = `${conversation.id}:${input.requestId}`;
      const previous = inFlight.get(key);
      if (previous) { await previous; return execute(name, input, action); }
      const work = (async () => {
        const commit = await action();
        return engine.store.transaction(() => {
          guard();
          const result = commit();
          engine.store.run('INSERT INTO tool_receipts VALUES(?,?,?,?,?)', conversation.id, input.requestId, name, digest, JSON.stringify(result));
          return result;
        });
      })();
      inFlight.set(key, work);
      try { return await work; } finally { inFlight.delete(key); }
    };
    const result = async (fn: () => Promise<Record<string, unknown>>) => {
      try { const value = await fn(); return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value }; }
      catch (error) { return { isError: true, content: [{ type: 'text' as const, text: engine.safeError(error) }] }; }
    };
    tools.send_user_message = server.registerTool('send_user_message', {
      description: '用户只能看到本工具发布的消息和附件，看不到任何普通 assistant 回复、思考、工具结果或内部回执。所有给用户的内容，包括问候、确认、澄清、进度、答案和最终交付，都必须通过本工具发送，普通回复不能替代。向用户发布不可编辑或撤回的消息。messages 按顺序分别显示正文和文件。示例：{"requestId":"deliver-001","messages":[{"content":"做好了，见附件"},{"attachments":[{"name":"汇报.html","path":"汇报.html"}]}]}。也接受 messages 中的纯字符串和直接文件对象。文件由本服务通过当前会话身份读取 path，调用 plugin_run 时不要传 files/read/write（该会话 MCP 来源不使用 BA 插件文件授权）。与顶层 content/attachments 二选一。发布不表示任务完成，用户回复始终交给主助手。',
      inputSchema: { requestId, content: z.string().max(64000).default(''), attachments: z.array(attachment).max(10).default([]), messages: z.array(messageItem).min(1).max(20).optional().describe('按顺序发布的消息列表：{content,attachments}，也可使用纯字符串或{name,path}文件对象；与顶层 content/attachments 二选一') },
    }, input => result(() => execute('send_user_message', input, async () => {
      if (input.messages && (input.content.trim() || input.attachments.length)) throw new Error('messages 与顶层 content/attachments 不能同时使用');
      const messages = input.messages?.map(item => typeof item === 'string' ? { content: item, attachments: [] } : 'name' in item ? { content: '', attachments: [item] } : item) ?? [{ content: input.content, attachments: input.attachments }];
      if (messages.some(m => !m.content.trim() && !m.attachments.length)) throw new Error('消息和附件不能同时为空');
      if (messages.reduce((n, m) => n + m.attachments.length, 0) > 10) throw new Error('一次发布最多 10 个附件');
      const bubbles: { content: string; files: Attachment[] }[] = [];
      for (const message of messages) {
        if (message.content.trim()) bubbles.push({ content: message.content, files: [] });
        for (const file of message.attachments) {
          let stored: Attachment;
          if (file.fileId) {
            const owned = engine.store.file(conversation.owner, file.fileId); if (!owned) throw new Error('附件不存在'); stored = owned;
          } else {
            const bytes = file.path ? await engine.blade.file(conversation, file.path) : Buffer.from(file.content!, 'utf8');
            guard();
            stored = engine.store.saveFile(conversation.owner, basename(file.name).replace(/[\r\n\x00]/g, '_'), file.mime ?? mimeFor(file.name), bytes);
          }
          bubbles.push({ content: '', files: [stored] });
        }
      }
      guard();
      return () => {
        // The whole batch and its receipt commit together: retries never publish a partial duplicate.
        const messageIds = bubbles.map(bubble => engine.store.insertMessage(conversation.owner, 'assistant', bubble.content, bubble.files, { source: conversation.id }));
        engine.store.debug(conversation.owner, conversation.id, 'published_message', { messageIds, attachments: bubbles.flatMap(b => b.files.map(f => f.id)) });
        engine.store.event(conversation.owner); return { messageId: messageIds[0], messageIds };
      };
    })));
    if (!conversation.task_id) {
      tools.delegate_task = server.registerTool('delegate_task', { description: '把实际任务委派给新的执行对话，立即返回 taskId。结果将回到主助手，执行对话也可直接给用户发布消息。', inputSchema: { requestId, title: z.string().min(1).max(120), instruction: z.string().min(1).max(64000), attachments: forwardedFiles } }, input => result(() => execute('delegate_task', input, () => () => ({ task: engine.delegation.delegate(conversation.owner, input) }))));
      tools.append_task = server.registerTool('append_task', { description: '为已有任务追加指令，复用其执行对话。允许给已完成或失败的任务追加，已停止任务不能追加。', inputSchema: { requestId, taskId: z.uuid(), instruction: z.string().min(1).max(64000), attachments: forwardedFiles } }, input => result(() => execute('append_task', input, () => () => ({ task: engine.delegation.append(conversation.owner, input.taskId, input.instruction, input.attachments) }))));
      tools.stop_task = server.registerTool('stop_task', { description: '由主助手停止指定任务，并取消该任务尚未执行的输入；停止其他任务不受影响。', inputSchema: { requestId, taskId: z.uuid() } }, input => result(() => execute('stop_task', input, () => () => ({ task: engine.delegation.stop(conversation.owner, input.taskId) }))));
    }
    // BA validates Draft 2020-12. MCP SDK's default Draft 7 schemas are rejected
    // before tools/call, even though initialization and discovery succeed.
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: Object.entries(tools).map(([name, tool]) => ({
      name, description: tool.description,
      inputSchema: z.toJSONSchema(tool.inputSchema as z.ZodObject, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as { type: 'object'; [key: string]: unknown },
    })) }));
    await server.connect(transport);
    reply.hijack();
    reply.raw.once('close', () => { void server.close(); });
    await transport.handleRequest(request.raw, reply.raw, request.body);
  } });
}
