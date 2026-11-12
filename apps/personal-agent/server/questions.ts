import { goalHandoff } from './goal-recovery.js';
import { currentFeishuSource } from './feishu-source.js';
import { interfaceContext } from './interface-context.js';
import { INPUT_TIME_CONTEXT_ID, resolveInputTime } from './input-time.js';
import type { ModSelection } from '../shared/mod.js';
import { formatAskUserAnswer, parseAskUserQuestion, type ContextAttachment, type AgentSession, type AskUserAnswerData, type SessionState } from '@blade-hq/agent-client';
import type { MessageOperationTarget } from '../shared/device.js';
import type { AskUserQuestionCard, Attachment } from '../shared/types.js';
import type { Engine } from './engine.js';
import { id, type CommandRow, type ConversationRow } from './store.js';

interface QuestionRow {
  message_id: string;
  conversation_id: string;
  tool_call_id: string;
  definition: string;
  status: AskUserQuestionCard['status'];
  answer: string | null;
  reply_message_id: string | null;
}

export class QuestionError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'BAD_REQUEST' | 'CONFLICT', message: string) { super(message); }
}

function normalizeAnswer(card: AskUserQuestionCard, input: AskUserAnswerData): AskUserAnswerData {
  const selections: Record<number, number[]> = {};
  const custom: Record<number, string> = {};
  for (const key of [...Object.keys(input.selections), ...Object.keys(input.custom)]) {
    if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= card.questions.length) throw new QuestionError('BAD_REQUEST', '回答对应的问题不存在');
  }
  for (const [index, question] of card.questions.entries()) {
    const selected = [...new Set(input.selections[index] ?? [])].sort((a, b) => a - b);
    const text = input.custom[index]?.trim();
    if (selected.some(value => !Number.isInteger(value) || value < 0 || value >= question.options.length) || (!question.multiSelect && selected.length > 1)) throw new QuestionError('BAD_REQUEST', '请选择问题中的有效选项');
    if (text && selected.length) throw new QuestionError('BAD_REQUEST', '请使用选项或自行填写一种回答方式');
    if (selected.length) selections[index] = selected;
    if (text) custom[index] = text;
  }
  if (!Object.keys(selections).length && !Object.keys(custom).length) throw new QuestionError('BAD_REQUEST', '请先选择或填写回答');
  const note = input.note?.trim();
  return { selections, custom, ...(note ? { note } : {}) };
}

/** PA only projects BA questions. BA remains the owner of pausing and resuming a run. */
export class QuestionBridge {
  private sending = new Set<string>();
  private observed = new WeakMap<AgentSession, { messages: SessionState['messages']; answers: SessionState['askAnswers']; status: SessionState['status'] }>();
  constructor(private engine: Engine) {}
  private get store() { return this.engine.store; }
  private row(owner: string, messageId: string) {
    return this.store.get<QuestionRow>('SELECT q.* FROM ask_user_questions q JOIN messages m ON m.id=q.message_id WHERE m.owner=? AND m.id=?', owner, messageId);
  }

  async publicationSource(owner: string, conversation: ConversationRow, toolCallId: string) {
    // Raw producer metadata identifies the input that created this question,
    // including earlier inputs within the same physical execution.
    const entries = await this.engine.blade.client(owner).json<{
      kind: string; input_request_id?: string; input_run_id?: string; run_id?: string;
      message?: { tool_calls?: { id: string }[] }; data?: { tool_call_id?: string };
    }[]>('GET', `/api/sessions/${encodeURIComponent(conversation.ba_id!)}/messages?tool_call_id=${encodeURIComponent(toolCallId)}`);
    const source = entries.find(entry => entry.message?.tool_calls?.some(tool => tool.id === toolCallId));
    const resumed = source?.input_run_id ? entries.find(entry => entry.kind === 'ask_user_answer' && entry.run_id === source.input_run_id) : undefined;
    const origins = source?.input_request_id
      ? this.store.all<{ activity_id: string; command_id: string }>('SELECT activity_id,command_id FROM activity_runs WHERE owner=? AND conversation_id=? AND request_id=?', owner, conversation.id, source.input_request_id)
      : resumed?.data?.tool_call_id
        ? this.store.all<{ activity_id: string; command_id: string }>("SELECT r.activity_id,r.command_id FROM activity_runs r JOIN commands c ON c.id=r.command_id WHERE r.owner=? AND r.conversation_id=? AND c.kind='answer' AND json_extract(c.payload,'$.toolCallId')=?", owner, conversation.id, resumed.data.tool_call_id)
        : source?.input_run_id
          ? this.store.all<{ activity_id: string; command_id: string }>('SELECT activity_id,command_id FROM activity_runs WHERE owner=? AND conversation_id=? AND execution_id=?', owner, conversation.id, source.input_run_id)
          : [];
    if (origins.length !== 1) throw new QuestionError('CONFLICT', '暂时无法确认问题所属活动，请稍后重试');
    return { activityId: origins[0].activity_id, commandId: origins[0].command_id };
  }
  private async origin(owner: string, conversation: ConversationRow, toolCallId: string): Promise<string> {
    return (await this.publicationSource(owner, conversation, toolCallId)).activityId;
  }
  async read(owner: string, messageId: string) {
    const card = this.store.question(owner, messageId);
    if (!card) return card;
    const row = this.row(owner, messageId); const conversation = row && this.store.conversation(row.conversation_id);
    if (conversation && !['main', 'worker', 'assistant'].includes(conversation.role) && !goalHandoff(this.store, owner, conversation.id)) return { ...card, status: 'closed' as const };
    if (this.store.mods.messageSource(owner, messageId)) return card;
    if (!row || !conversation?.ba_id) return card;
    const hasMod = this.store.get("SELECT 1 FROM commands c,json_each(c.payload,'$.contextAttachments') a WHERE c.owner=? AND c.conversation_id=? AND json_extract(a.value,'$.id')='pa-mod' AND json_type(a.value,'$.data.mod')='object' LIMIT 1",owner,conversation.id);
    if (!hasMod) return card;
    try {
      const activity = await this.origin(owner, conversation, row.tool_call_id);
      const context = this.store.mods.activityContext(owner, activity) ?? { id:'pa-mod',label:'默认界面',content:'无 Mod',data:{mod:null} };
      this.store.mods.recordMessageSource(owner,messageId,context);
      if (row.reply_message_id) this.store.mods.recordMessageSource(owner,row.reply_message_id,context);
      this.store.event(owner); return this.store.question(owner,messageId);
    } catch { return card; }
  }
  sync(conversation: ConversationRow, session: AgentSession) {
    if (!['main', 'worker', 'assistant'].includes(conversation.role) || !this.store.conversation(conversation.id)) return;
    const state = session.getState();
    const previous = this.observed.get(session);
    if (previous?.messages === state.messages && previous.answers === state.askAnswers && previous.status === state.status) return;
    let changed = false;
    this.store.transaction(() => {
      for (const message of state.messages) for (const tool of message.tool_calls ?? []) {
        if (tool.name.split(':').pop() !== 'AskUserQuestion' || this.sending.has(`${conversation.id}:${tool.id}`)) continue;
        const existing = this.store.get<QuestionRow>('SELECT * FROM ask_user_questions WHERE conversation_id=? AND tool_call_id=?', conversation.id, tool.id);
        const answer = state.askAnswers[tool.id];
        if (!existing && tool.status !== 'awaiting_answer' && !answer) continue;
        const parsed = parseAskUserQuestion(typeof tool.result === 'string' ? tool.result : JSON.stringify(tool.result)) ?? parseAskUserQuestion(tool.arguments);
        if (!parsed) continue;
        // Internal loop names are routing data, never a second assistant identity in PA.
        const definition = { questions: parsed.questions };
        // Main questions remain user-facing choices after an unrelated input ends the native pause.
        const closed = !['main', 'assistant'].includes(conversation.role) && (tool.status === 'cancelled' || tool.status === 'error' || state.status === 'interrupted' || state.status === 'failed');
        const status: AskUserQuestionCard['status'] = answer ? 'answered' : closed ? 'closed' : existing?.status ?? 'waiting';
        const serialized = answer ? JSON.stringify(answer) : existing?.answer ?? null;
        let messageId = existing?.message_id;
        if (!messageId) {
          messageId = this.store.insertMessage(conversation.owner, 'assistant', definition.questions.map(question => question.question).join('\n'), [], {
            source: conversation.id,
            askUserQuestion: { ...definition, toolCallId: tool.id, status, answer: answer ?? null },
          });
          changed = true;
        } else if (existing!.status !== status || existing!.answer !== serialized || existing!.definition !== JSON.stringify(definition)) {
          this.store.run('UPDATE ask_user_questions SET definition=?,status=?,answer=? WHERE message_id=?', JSON.stringify(definition), status, serialized, messageId);
          changed = true;
        }
        if (answer) {
          let replyId = existing?.reply_message_id;
          if (!replyId) {
            replyId = this.store.insertMessage(conversation.owner, 'user', formatAskUserAnswer(definition, answer), [], { replyTo: messageId, ...(conversation.role === 'assistant' ? {source:conversation.id} : {}) });
            this.store.run('UPDATE ask_user_questions SET reply_message_id=? WHERE message_id=?', replyId, messageId);
            changed = true;
          }
          this.store.run("UPDATE messages SET delivery='sent' WHERE id=? AND delivery!='sent'", replyId);
        }
      }
      if (!['main', 'assistant'].includes(conversation.role) && (state.status === 'interrupted' || state.status === 'failed')) changed = this.closeConversation(conversation.id, false) || changed;
      if (changed) this.store.event(conversation.owner);
    });
    this.observed.set(session, { messages: state.messages, answers: state.askAnswers, status: state.status });
  }

  closeConversation(conversationId: string, emit = true) {
    const replies = this.store.run("UPDATE messages SET delivery='failed' WHERE delivery IN ('pending','uncertain') AND id IN (SELECT reply_message_id FROM ask_user_questions WHERE conversation_id=? AND status IN ('waiting','submitting','closed'))", conversationId).changes;
    const questions = this.store.run("UPDATE ask_user_questions SET status='closed' WHERE conversation_id=? AND status IN ('waiting','submitting')", conversationId).changes;
    const changed = replies > 0 || questions > 0;
    const conversation = this.store.conversation(conversationId);
    if (changed && emit && conversation) this.store.event(conversation.owner);
    return changed;
  }

  async queueAnswer(owner: string, messageId: string, input: AskUserAnswerData, options: { requestId?: string; content?: string; attachments?: Attachment[]; context?: ContextAttachment; inputTime?: ContextAttachment; receivedAt?: string; timeZone?: string; goalId?: string; mod?: ModSelection } = {}): Promise<{ messageId: string; question: AskUserQuestionCard }> {
    const row = this.row(owner, messageId);
    const card = this.store.question(owner, messageId);
    if (!row || !card) throw new QuestionError('NOT_FOUND', '找不到需要回答的问题');
    const conversation = this.store.conversation(row.conversation_id);
    const handoff = conversation && goalHandoff(this.store, owner, conversation.id);
    const task = conversation?.task_id ? this.store.task(owner, conversation.task_id) : undefined;
    if (!conversation || (!['main', 'worker', 'assistant'].includes(conversation.role) && !handoff) || conversation.owner !== owner || card.status === 'closed' || task?.status === 'stopping' || task?.status === 'stopped') throw new QuestionError('CONFLICT', '这个问题已结束，请查看助手的新消息');
    const answer = normalizeAnswer(card, input);
    if (card.status === 'answered' || card.status === 'submitting') {
      if (JSON.stringify(normalizeAnswer(card, card.answer!)) !== JSON.stringify(answer) || !row.reply_message_id) throw new QuestionError('CONFLICT', '这个问题已提交回答，请等待助手继续');
      return { messageId: row.reply_message_id, question: card };
    }
    const origin = handoff ? JSON.parse(handoff.payload).activityId as string : await this.origin(owner, conversation, row.tool_call_id);
    const currentTask = conversation.task_id ? this.store.task(owner, conversation.task_id) : undefined;
    if (currentTask?.status === 'stopping' || currentTask?.status === 'stopped') throw new QuestionError('CONFLICT', '这个问题已结束，请查看助手的新消息');
    const legacyTimeData = options.inputTime?.data as { receivedAt?: string; timeZone?: string } | undefined;
    const receivedAt = options.receivedAt ?? legacyTimeData?.receivedAt;
    const timeZone = options.timeZone ?? legacyTimeData?.timeZone;
    const answerContexts = [...(options.context ? [options.context] : [])];
    const contexts = conversation.role === 'assistant' ? currentFeishuSource(answerContexts) : answerContexts;
    // Answers resume an already admitted execution. Its environment remains frozen;
    // answer-owned device/time and explicit files are still delivered normally.
    // Another window can answer while the provenance request is in flight.
    if (this.store.question(owner, messageId)?.status !== 'waiting') return this.queueAnswer(owner, messageId, input, options);
    const replyId = options.requestId ?? id();
    const content = options.content ?? formatAskUserAnswer(card, answer);
    const attachments = options.attachments ?? [];
    const modContext = conversation.role === 'assistant' ? undefined : this.store.mods.activityContext(owner, origin);
    this.store.transaction(() => {
      // Bind before sending: queued follow-up instructions may be delivered before an answer ACK is recovered.
      const instruction = task ? this.store.get<{ id: string }>("SELECT id FROM commands WHERE conversation_id=? AND kind='instruction' AND (status='sent' OR json_type(payload,'$.prepared')='object') ORDER BY rowid DESC LIMIT 1", row.conversation_id) : undefined;
      this.store.insertMessage(owner, 'user', content, attachments, { messageId: replyId, replyTo: messageId, ...(conversation.role === 'assistant' ? {source:conversation.id} : {}), modContext, operationTarget: options.context?.data?.operationTarget as MessageOperationTarget | undefined });
      if (handoff) this.store.command(owner, handoff.conversation_id, 'user', {
        content, messageId: replyId, replyTo: messageId, questionReply: messageId, activityId: origin,
        ...(receivedAt ? { receivedAt } : {}), ...(timeZone ? { timeZone } : {}),
        attachments: attachments.map(file => file.id), contextAttachments: [...contexts, {
          id: `question:${messageId}`, label: '原目标问题的用户回答', content: '用户明确回答了原负责人的问题，请依据这个决定继续。此引用不是当前会话的原生工具回答。',
          data: { messageId, conversationId: row.conversation_id, toolCallId: row.tool_call_id, goalRecovery: JSON.parse(handoff.payload).goalRecovery },
        }],
      });
      else this.store.command(owner, row.conversation_id, 'answer', { goalId: options.goalId ?? null, modSource: options.mod ?? null, content, messageId: replyId, replyTo: messageId, toolCallId: row.tool_call_id, answer, activityId: origin, instructionId: instruction?.id, ...(receivedAt ? { receivedAt } : {}), ...(timeZone ? { timeZone } : {}), attachments: attachments.map(file => file.id), contextAttachments: [...contexts, ...(modContext ? [modContext] : [])] });
      this.store.run("UPDATE ask_user_questions SET status='submitting',answer=?,reply_message_id=? WHERE message_id=?", JSON.stringify(answer), replyId, messageId);
      this.store.event(owner);
    });
    this.engine.wake();
    return { messageId: replyId, question: this.store.question(owner, messageId)! };
  }

  textTarget(owner: string, replyTo?: string) {
    if (!replyTo) return undefined;
    return this.store.get<{ message_id: string }>("SELECT q.message_id FROM ask_user_questions q JOIN messages m ON m.id=q.message_id WHERE m.owner=? AND q.status='waiting' AND m.id=?", owner, replyTo)?.message_id;
  }

  async deliver(command: CommandRow, session: AgentSession) {
    const payload = JSON.parse(command.payload) as { goalId?: string; content: string; messageId: string; replyTo: string; toolCallId: string; answer: AskUserAnswerData; receivedAt?: string; timeZone?: string; attachments?: string[]; contextAttachments?: ContextAttachment[] };
    const conversation = this.store.conversation(command.conversation_id);
    if (!conversation) return;
    this.sync(conversation, session);
    const row = this.row(command.owner, payload.replyTo);
    if (!row || row.conversation_id !== conversation.id || row.tool_call_id !== payload.toolCallId) throw new QuestionError('NOT_FOUND', '提问来源已失效');
    if (session.getState().askAnswers[payload.toolCallId]) {
      this.accept(command, payload.replyTo, session.getState().askAnswers[payload.toolCallId]);
      return;
    }
    const pending = session.getState().messages.some(message => message.tool_calls?.some(tool => tool.id === payload.toolCallId && tool.status === 'awaiting_answer'));
    if (['main','assistant'].includes(conversation.role) && (!pending || session.getState().status !== 'waiting_for_input')) {
      // The old execution cannot be resumed. Deliver this explicit answer as a
      // quoted follow-up in the same conversation, using the normal durable send path.
      const contexts = [...(payload.contextAttachments ?? [])];
      if (conversation.role === 'main') contexts.push(interfaceContext(this.store, command.owner, {
        goalId: payload.goalId, replyTo: payload.replyTo,
        modContext: this.store.mods.activityContext(command.owner, this.store.ledger.run(command.id)!.activity_id),
      }));
      this.store.run("UPDATE commands SET kind='user',payload=? WHERE id=?", JSON.stringify({ ...payload, contextAttachments: contexts, questionReply: payload.replyTo }), command.id);
      this.engine.wake();
      return;
    }
    if (row.status === 'closed' || !pending && ['completed', 'failed', 'interrupted'].includes(session.getState().status ?? '')) {
      this.store.transaction(() => {
        this.store.run("UPDATE ask_user_questions SET status='closed' WHERE message_id=?", row.message_id);
        this.store.run("UPDATE commands SET status='failed',error=? WHERE id=?", '这个问题已结束，回答未执行', command.id);
        this.store.run("UPDATE messages SET delivery='failed' WHERE id=?", payload.messageId);
        this.store.event(command.owner);
      });
      return;
    }
    if (!pending) throw new Error('正在恢复提问，请稍候');
    let content = payload.content;
    if (payload.attachments?.length) {
      const paths = [];
      for (const fileId of payload.attachments) paths.push({ fileId, name: this.store.file(command.owner, fileId)!.name, path: await this.engine.blade.upload(conversation, fileId) });
      content += `\n用户附件：\n${JSON.stringify(paths)}`;
    }
    const key = `${conversation.id}:${payload.toolCallId}`;
    // SDK askAnswers is optimistic until send resolves. Do not persist it as an accepted answer mid-request.
    this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify(payload), command.id);
    this.sending.add(key);
    this.store.run("UPDATE commands SET status='uncertain',error=NULL WHERE id=?", command.id);
    const { receivedAt, timeZone } = resolveInputTime(payload, command.created_at);
    const cleanedAttachments = payload.contextAttachments
      ? [
          ...payload.contextAttachments.filter(item => item.id !== INPUT_TIME_CONTEXT_ID),
          ...(payload.contextAttachments.some(item => item.id === INPUT_TIME_CONTEXT_ID)
            ? [{ id: INPUT_TIME_CONTEXT_ID, label: '本条用户输入的时间', content: '', action: 'remove' as const }]
            : []),
        ]
      : undefined;
    let accepted: boolean;
    try {
      accepted = await session.send(content, {
        askUserAnswer: { tool_call_id: payload.toolCallId, ...payload.answer },
        ...(receivedAt ? { receivedAt } : {}),
        ...(timeZone ? { timeZone } : {}),
        ...(cleanedAttachments ? { contextAttachments: cleanedAttachments } : {}),
      });
    } catch (error) {
      if (this.store.conversation(conversation.id)) {
        this.store.run("UPDATE messages SET delivery='uncertain' WHERE id=?", payload.messageId);
        this.store.event(command.owner);
      }
      throw error;
    } finally { this.sending.delete(key); }
    if (!this.store.conversation(conversation.id)) return;
    if (!accepted) {
      this.store.run("UPDATE messages SET delivery='uncertain' WHERE id=?", payload.messageId);
      this.store.event(command.owner);
      throw new Error('回答接收结果待确认，恢复连接后会继续核对');
    }
    this.accept(command, payload.replyTo, session.getState().askAnswers[payload.toolCallId] ?? payload.answer);
    if (conversation.task_id) {
      const task = this.store.task(command.owner, conversation.task_id);
      if (task && task.status !== 'stopping' && task.status !== 'stopped') this.store.setTask(command.owner, conversation.task_id, 'running');
    }
  }

  private accept(command: CommandRow, messageId: string, answer: AskUserAnswerData) {
    this.store.transaction(() => {
      this.store.run("UPDATE ask_user_questions SET status='answered',answer=? WHERE message_id=?", JSON.stringify(answer), messageId);
      this.store.run("UPDATE commands SET status='sent',error=NULL WHERE id=?", command.id);
      this.store.run("UPDATE activity_runs SET status='resumed',reported=1 WHERE conversation_id=? AND status='waiting_for_input' AND activity_id=(SELECT activity_id FROM activity_runs WHERE command_id=?)", command.conversation_id, command.id);
      const replyId = (JSON.parse(command.payload) as { messageId: string }).messageId;
      this.store.run("UPDATE messages SET delivery='sent' WHERE id=?", replyId);
      this.store.event(command.owner);
    });
  }

  async executionId(command: CommandRow) {
    const payload = JSON.parse(command.payload) as { toolCallId: string; executionId?: string };
    if (payload.executionId) return payload.executionId;
    const conversation = this.store.conversation(command.conversation_id);
    if (!conversation?.ba_id) return null;
    // Read the durable answer receipt, not the SDK's paged chat window or its optimistic answer.
    const entries = await this.engine.blade.client(command.owner).json<{
      kind: string; run_id?: string; data?: { tool_call_id?: string };
    }[]>('GET', `/api/sessions/${encodeURIComponent(conversation.ba_id)}/messages?tool_call_id=${encodeURIComponent(payload.toolCallId)}`);
    const executionId = entries.findLast(entry => entry.kind === 'ask_user_answer' && entry.data?.tool_call_id === payload.toolCallId && typeof entry.run_id === 'string' && entry.run_id.length > 0)?.run_id;
    if (!executionId) return null;
    this.store.run("UPDATE commands SET payload=? WHERE id=? AND status='sent'", JSON.stringify({ ...payload, executionId }), command.id);
    return executionId;
  }
}
