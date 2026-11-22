import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FeishuBotConnection, FeishuBotReferenceScope } from '@blade-hq/agent-client';
import { BladeApiError } from '@blade-hq/agent-client';
import { Store } from '../server/store.js';
import { Engine } from '../server/engine.js';
import { createRouter } from '../server/router.js';
import type { BotInput } from '../server/feishu-bots.js';
import { testConfig } from './support.js';
import Fastify from 'fastify';
import { registerPush } from '../server/push.js';
import { conversationTools } from '../server/tools.js';
import { currentFeishuSource } from '../server/feishu-source.js';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'pa-feishu-bots-'));
  const config = testConfig({ dataDir: directory });
  let store = new Store(directory, config), engine = new Engine(store, config);
  const remote = new Map<string, FeishuBotConnection>();
  const requests = new Map<string, string>();
  const creates: string[] = [], sends: {owner:string;connection:string;message:string;key:string;text:string}[] = [];
  const receipts: string[] = [], files: {owner:string;connection:string;chat:string;key:string}[] = [];
  let unknown = false, lostCreate = false;
  let disconnectFailure: 'after' | 'network' | 'route404' | 'wrongScope' | 'unscoped' | 'other404' | 'scoped' | undefined;
  const disconnected = new Set<string>();
  let lostReply: 'before' | 'after' | undefined, lostUpload = false, lostFile = false;
  let lookup: 'normal' | 'unknown' | 'network' = 'normal';
  const registered = new Map<string, {operation_id:string;status:string;message_id?:string;result?:unknown;error?:{code:string;message:string}}>();
  let replyRejection: string | undefined, uploadRejection: string | undefined;
  const uploads: string[] = [];
  let forwardFailure = false, resourceMode: 'ready' | 'network' | 'large' | 'denied' = 'ready';
  let officeConnected = true;
  let readOffice: ((owner: string, signal?: AbortSignal) => unknown) | undefined;
  const officeReads: string[] = [];
  const documents: {owner:string;connection:string;scope:FeishuBotReferenceScope;type:string}[] = [];
  let history: unknown[] = [];
  const reads: { connection: string; chatId: string; scope: FeishuBotReferenceScope; pageToken?: string }[] = [];
  let readFailure = false;
  let readRecovery: 'user' | 'bot' | 'otherBot' = 'user';
  let nameFailure = false;
  function install() {
    engine.wake = () => {};
    engine.blade.retire = async () => {};
    engine.blade.client = ((owner: string) => ({
      json: async () => history,
      connectors: { async authorization(_name: string, options?: {signal?: AbortSignal}) {
        officeReads.push(owner);
        if (readOffice) return readOffice(owner, options?.signal);
        return officeConnected ? {connection_id:`office-${owner}`,reference_scope:{connection_id:`office-${owner}`,app_id:`office-app-${owner}`},enabled:true} : {}; } },
      feishuBots: {
        async getChatInfo(_connection: string, request: {reference_scope:FeishuBotReferenceScope;chat_id:string}) {
          if (nameFailure) throw new Error('群名读取无权限');
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,data:{code:0,data:{name:`群名 ${request.chat_id}`}}};
        },
        async listChatMembers(_connection: string, request: {reference_scope:FeishuBotReferenceScope}) {
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,data:{code:0,data:{items:[{member_id:'ou_sender',name:'原发送人'}]}}};
        },
        async getHistory(connection: string, request: {reference_scope:FeishuBotReferenceScope;chat_id:string;page_token?:string}) {
          reads.push({connection,chatId:request.chat_id,scope:request.reference_scope,pageToken:request.page_token});
          if (readFailure) return {ok:false,outcome:'failed',reference_scope:request.reference_scope,error:{code:'APP_PERMISSION_MISSING',retryable:false,message:'机器人无权读取该群历史',platform_code:'99991672',
            platform_diagnostic:{permission_violations:[{subject:'im:message.history:readonly',type:'action_scope_required'}]},authorization_required:readRecovery === 'user' ? {identity:'user',capabilities:['user_read_group']} : {identity:'bot',connection_id:readRecovery === 'otherBot' ? 'another-connection' : connection,app_id:request.reference_scope.app_id,capabilities:['bot_read_group_history'],required_scopes:['im:message:readonly','im:message.group_msg']}}};
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,data:{code:0,data:{
            items:[{message_id:'history-message',chat_id:request.chat_id,msg_type:'text',body:{content:JSON.stringify({text:'历史正文'})},sender:{id:'ou_sender',id_type:'open_id',sender_type:'user'},create_time:'1794268800000',update_time:'1794268800000'}],
            has_more:!request.page_token,page_token:request.page_token?undefined:'next-page',
          }}};
        },
        async getDocumentMetadata(connection: string, request: {reference_scope:FeishuBotReferenceScope;type:string;token:string}) {
          assert.equal(connection, `office-${owner}`);
          assert.deepEqual(request.reference_scope,{connection_id:connection,app_id:`office-app-${owner}`});
          documents.push({owner,connection,scope:request.reference_scope,type:request.type});
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,data:{code:0,data:{metas:[{doc_token:request.token,doc_type:request.type,title:'已有办公权限的文档'}]}}};
        },
        async getUserInfo(_connection: string, request: {reference_scope:FeishuBotReferenceScope}) {
          if (nameFailure) throw new Error('姓名不可见');
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,data:{code:0,data:{user:{name:'原发送人'}}}};
        },
        async getForwardedMessages(_connection: string, request: {reference_scope:FeishuBotReferenceScope}) {
          if (forwardFailure) throw new Error('转发查询暂不可用');
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,data:{code:0,data:{items:[{message_id:'child-message',chat_id:'group-a',msg_type:'text',body:{content:JSON.stringify({text:'转发子正文'})},sender:{id:'ou_sender',id_type:'open_id',sender_type:'user'},create_time:'1794268800000',update_time:'1794268800000'}]}}};
        },
        async downloadResource(_connection: string, request: {reference_scope:FeishuBotReferenceScope}) {
          if (resourceMode === 'network') throw new Error('附件查询暂不可用');
          if (resourceMode === 'denied') return {ok:false,outcome:'failed',reference_scope:request.reference_scope,error:{code:'UNSUPPORTED',retryable:false,message:'此附件不支持下载'}};
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,data:{artifact_id:'inbound',reference_scope:request.reference_scope,size:resourceMode==='large'?21*1024*1024:12,name:'输入.txt',content_type:'text/plain'}};
        },
        async downloadArtifact() { return new Response('附件正文'); },
        async create(requestId: string) {
          creates.push(`${owner}:${requestId}`);
          const key = `${owner}:${requestId}`;
          let connectionId = requests.get(key);
          if (!connectionId) {
            connectionId = `bot-${remote.size + 1}`; requests.set(key, connectionId);
            remote.set(connectionId, { connection_id: connectionId, provider: 'feishu', purpose: 'bot', reference_scope: {connection_id:connectionId},
              phase: 'app', user_authorized: false, delivery_bound: false });
          }
          if (lostCreate) { lostCreate = false; throw new Error('创建响应丢失'); }
          return remote.get(connectionId)!;
        },
        async get(connectionId: string) { return remote.get(connectionId)!; },
        async authorize(connectionId: string, _action: string, options: {capabilities?:string[]}) {
          if (_action !== 'permissions') assert.equal(options.capabilities, undefined);
          else assert.deepEqual(options.capabilities?.slice(0, 3), ['bot_receive_p2p', 'bot_receive_at', 'bot_send']);
          const view = remote.get(connectionId)!;
          const ready = { ...view, app_id: `cli_${connectionId}`, reference_scope: {connection_id:connectionId,app_id:`cli_${connectionId}`}, phase: 'ready' as const };
          remote.set(connectionId, ready); return ready;
        },
        async bind(connectionId: string, url: string) {
          assert.match(url, /\/api\/push\/feishu-bot\//);
          const view = {...remote.get(connectionId)!,delivery_bound:true,subscription_state:'enabled' as const};
          remote.set(connectionId, view); return view;
        },
        async pause(connectionId: string) { return {...remote.get(connectionId)!,subscription_state:'paused' as const}; },
        async resume(connectionId: string) { return {...remote.get(connectionId)!,subscription_state:'enabled' as const}; },
        async disconnect(connectionId: string) {
          const failure = disconnectFailure;
          if (failure === 'after') { disconnected.add(connectionId); disconnectFailure = undefined; throw new Error('断开响应丢失'); }
          if (failure === 'network') throw new Error('断开网络未知');
          if (failure === 'route404') throw new BladeApiError(new Response('<html>route not found</html>',{status:404}));
          if (failure === 'wrongScope') throw new BladeApiError(Response.json({code:'NOT_FOUND',reference_scope:{connection_id:'another-bot',app_id:'another-app'}},{status:404}));
          if (failure === 'unscoped') throw new BladeApiError(Response.json({code:'NOT_FOUND'},{status:404}));
          if (failure === 'other404') throw new BladeApiError(Response.json({code:'RESOURCE_NOT_FOUND',detail:'上游资源不存在'},{status:404}));
          if (failure === 'scoped') throw new BladeApiError(Response.json({code:'NOT_FOUND',reference_scope:{connection_id:connectionId,app_id:`cli_${connectionId}`}},{status:404}));
          if (disconnected.has(connectionId)) throw new BladeApiError(Response.json({detail:'SW 中的连接已不存在，请重新连接',code:'',trace_id:''},{status:404}));
          disconnected.add(connectionId);
          return {disconnected:true};
        },
        async replyMessage(connection: string, request: {message_id:string;text:string;idempotency_key:string;reference_scope:FeishuBotReferenceScope}) {
          assert.ok(Buffer.byteLength(request.text,'utf8')<=60000);
          sends.push({owner,connection,message:request.message_id,key:request.idempotency_key,text:request.text});
          const lost = lostReply; lostReply = undefined;
          if (lost === 'before') throw new Error('登记前网络失败');
          registered.set(request.idempotency_key,{operation_id:`operation-${request.idempotency_key}`,status:'succeeded',message_id:`remote-${request.idempotency_key}`});
          if (replyRejection) {
            registered.set(request.idempotency_key,{operation_id:`operation-${request.idempotency_key}`,status:'rejected',error:{code:replyRejection,message:'发送权限尚未补齐'}});
            return {ok:false,outcome:'unknown',reference_scope:request.reference_scope,trace_id:'trace'};
          }
          if (lost === 'after') throw new Error('发送成功但响应丢失');
          return {ok:!unknown,outcome:unknown?'unknown':'success',reference_scope:request.reference_scope,trace_id:'trace',
            data:{operation_id:`operation-${request.idempotency_key}`,status:unknown?'unknown':'succeeded',message_id:`remote-${request.idempotency_key}`}};
        },
        async getReceipt(_connection: string, request: {operation_id?:string;request_id?:string;idempotency_key?:string;reference_scope:FeishuBotReferenceScope}) {
          const key = request.operation_id ?? request.request_id ?? request.idempotency_key!;
          receipts.push(key);
          if (lookup === 'network') throw new Error('查询回执网络失败');
          if (lookup === 'unknown') return {ok:true,outcome:'unknown',reference_scope:request.reference_scope,trace_id:'trace',data:{status:'unknown'}};
          const data = registered.get(key.replace(/^operation-/,''));
          return data ? {ok:true,outcome:data.status==='succeeded'?'success':'failed',reference_scope:request.reference_scope,trace_id:'trace',data}
            : {ok:false,outcome:'failed',reference_scope:request.reference_scope,trace_id:'trace',error:{code:'NOT_FOUND',message:'原请求尚未登记'}};
        },
        async uploadArtifact(connection: string, file: Blob, name: string) {
          assert.equal(await file.text(), '文件内容');
          return {artifact_id:'artifact',name,size:file.size,content_type:file.type,reference_scope:remote.get(connection)!.reference_scope};
        },
        async uploadFile(_connection: string, request: {reference_scope:FeishuBotReferenceScope;request_id:string}) {
          uploads.push(request.request_id);
          const data = {operation_id:`operation-${request.request_id}`,status:'succeeded',result:{code:0,data:{file_key:'file-key'}}};
          registered.set(request.request_id,data);
          if (uploadRejection) return {ok:true,outcome:'success',reference_scope:request.reference_scope,trace_id:'trace',data:{operation_id:`operation-${request.request_id}`,status:'rejected',error:{code:uploadRejection,message:'文件权限尚未补齐'}}};
          if (lostUpload) { lostUpload = false; throw new Error('上传成功但响应丢失'); }
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,trace_id:'trace',data};
        },
        async replyTypedMessage(connection: string, request: {request_id:string;reference_scope:FeishuBotReferenceScope;params:{message_id:string}}) {
          const source = store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE connection_id=? AND message_id=?',connection,request.params.message_id)!;
          files.push({owner,connection,chat:source.chat_id,key:request.request_id});
          const data = {operation_id:`operation-${request.request_id}`,status:'succeeded',result:{code:0,data:{message_id:'remote-file'}}};
          registered.set(request.request_id,data);
          if (lostFile) { lostFile = false; throw new Error('文件发送成功但响应丢失'); }
          return {ok:true,outcome:'success',reference_scope:request.reference_scope,trace_id:'trace',data};
        },
      },
    })) as unknown as typeof engine.blade.client;
  }
  install();
  store.saveUser({id:'alice',name:'Alice',avatar:null},'alice-token');
  store.saveUser({id:'child',name:'Child',avatar:null},'child-token');
  const api = (owner = 'alice') => createRouter(engine).createCaller({ owner, engine });
  return {
    get store() { return store; }, get engine() { return engine; }, api, remote, creates, sends, files, receipts, uploads, documents, reads, officeReads,
    failRead(value: boolean, recovery: typeof readRecovery = 'user') { readFailure = value; readRecovery = recovery; },
    failNames(value: boolean) { nameFailure = value; },
    setOffice(read: typeof readOffice) { readOffice = read; },
    setOfficeConnected(value: boolean) { officeConnected = value; },
    rejectReply(code?: string) { replyRejection = code; }, rejectUpload(code?: string) { uploadRejection = code; },
    loseReply(value: 'before' | 'after') { lostReply = value; }, setLookup(value: typeof lookup) { lookup = value; },
    loseUpload() { lostUpload = true; }, loseFile() { lostFile = true; },
    setForwardFailure(value: boolean) { forwardFailure = value; }, setResourceMode(value: typeof resourceMode) { resourceMode = value; },
    setUnknown(value: boolean) { unknown = value; }, loseCreate() { lostCreate = true; }, setHistory(value: unknown[]) { history = value; },
    setDisconnectFailure(value: typeof disconnectFailure) { disconnectFailure = value; },
    async bot(owner = 'alice') {
      const assistant = await api(owner).createAssistant({name:'小 P'});
      await api(owner).createFeishuBot({assistantId:assistant.id,requestId:crypto.randomUUID()});
      await api(owner).authorizeFeishuBot({assistantId:assistant.id,action:'finish',options:{capabilities:['mail_read']}});
      const binding = engine.feishuBots.binding(owner,assistant.id)!;
      return { assistant, binding, token:store.decrypt(binding.token_secret) };
    },
    restart() { engine.close(); store.close(); store = new Store(directory,config); engine = new Engine(store,config); install(); },
    close() { engine.close(); store.close(); rmSync(directory,{recursive:true,force:true}); },
  };
}
function event(connection: string, message: string, chat = 'group-a') {
  const raw = {message_id:message,chat_id:chat,chat_type:'group',message_type:'text',content:JSON.stringify({text:'原始正文 @_user_1'}),mentions:[{key:'@_user_1',id:{open_id:'ou_bot'},name:'小 P'}],create_time:'1794268800000',update_time:'1794268800000'};
  return {platform:'feishu',recipient_type:'bot',connection_id:connection,app_id:`cli_${connection}`,message_id:message,chat_id:chat,chat_type:'group',sender_id:'ou_sender',mentions_bot:true,
    delivery_id:`delivery-${message}`,reference_scope:{connection_id:connection,app_id:`cli_${connection}`},raw,
    raw_event:{schema:'2.0',header:{event_id:`event-${message}`},event:{message:raw,sender:{sender_type:'user',sender_id:{open_id:'ou_sender'}}}}};
}
async function input(f: ReturnType<typeof fixture>, bot: Awaited<ReturnType<ReturnType<typeof fixture>['bot']>>, message: string, chat = 'group-a') {
  await f.engine.feishuBots.receive(bot.token,event(bot.binding.connection_id!,message,chat));
  const row = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?',message)!;
  f.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE id=?',JSON.stringify({content:message,attachments:[],metadata:{}}),row.id);
  await f.engine.feishuBots.tick();
  return f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE id=?',row.id)!;
}
function publish(f: ReturnType<typeof fixture>, row: BotInput, content: string, attachments: import('../shared/types.js').Attachment[] = []) {
  const run = f.store.ledger.run(row.command_id!)!;
  return f.store.ledger.source.run({commandId:row.command_id!,activityId:run.activity_id},()=>f.store.insertMessage(row.owner,'assistant',content,attachments,{source:row.assistant_id}));
}

test('连续模型恢复与重启保留原机器人输入：来源读取、回复和附件不串到较新的群', async () => {
  const f = fixture();
  try {
    const bot = await f.bot();
    const first = await input(f, bot, 'failed-bot-input', 'group-a');
    await input(f, bot, 'newer-bot-input', 'group-b');
    f.store.run("UPDATE conversations SET ba_id='ba-recovery' WHERE id=?", bot.assistant.id);
    f.store.ledger.prepare(first.command_id!, 'bot-request');
    f.store.ledger.bind(bot.assistant.id, 'failed-bot-run', 'bot-request');
    const entries = [
      { kind: 'message', input_run_id: 'failed-bot-run', client_request_id: 'bot-request', message: { role: 'user' } },
      { kind: 'run_end', run_id: 'failed-bot-run', status: 'failed' },
      { kind: 'run_start', run_id: 'continued-bot-one', model_recovery_from: 'failed-bot-run' },
      { kind: 'run_end', run_id: 'continued-bot-one', status: 'failed' },
      { kind: 'run_start', run_id: 'continued-bot-two', model_recovery_from: 'continued-bot-one' },
    ];
    const recovery = f.store.ledger.bindModelRecovery(bot.assistant.id, 'continued-bot-two', entries);
    assert.notEqual(recovery.commandId, first.command_id);
    assert.equal(JSON.parse(f.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?', recovery.commandId)!.payload).modelRecoveryFrom, first.command_id);
    f.restart();
    const conversation = f.store.conversation(bot.assistant.id)!;
    const tools = conversationTools(f.engine, conversation);
    const context = { sessionId: 'ba-recovery', executionId: 'continued-bot-two', signal: new AbortController().signal };
    const read = await tools.find(t => t.name === 'read_feishu_source_messages')!.handler({}, context);
    assert.equal(read.isError, undefined, JSON.stringify(read));
    assert.equal(f.reads.at(-1)!.chatId, 'group-a');
    const args = { requestId: 'recovered-bot-publish', content: '恢复后的答复', attachments: [{ name: '恢复.txt', content: '文件内容' }] };
    const publication = await tools.find(t => t.name === 'send_user_message')!.handler(args, context);
    assert.equal(publication.isError, undefined, JSON.stringify(publication));
    await f.engine.feishuBots.tick();
    await f.engine.feishuBots.tick();
    assert.equal(f.sends.at(-1)!.message, 'failed-bot-input');
    assert.equal(f.files.at(-1)!.chat, 'group-a');
    assert.ok(f.store.all<{input_id:string}>('SELECT input_id FROM feishu_bot_outputs').every(row => row.input_id === first.id));
    assert.ok(f.store.all<{command_id:string}>('SELECT command_id FROM activity_publications').every(row => row.command_id === recovery.commandId));
    f.restart();
    await f.engine.feishuBots.tick();
    assert.equal(f.sends.length, 1);
    assert.equal(f.files.length, 1);
    assert.equal(f.engine.feishuBots.input('another-owner', conversation.id, recovery.commandId), undefined);
  } finally { f.close(); }
});

test('飞书来源按持久输入投影，实时历史与重启一致且隔离 owner',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    const first = await input(f,bot,'source-a','group-a');
    const second = await input(f,bot,'source-b','group-b');
    const payload = JSON.parse(first.payload);
    f.store.run('UPDATE feishu_bot_inputs SET payload=?,converted=? WHERE id=?',JSON.stringify({...payload,chat_name:'财务群'}),JSON.stringify({content:'source-a',attachments:[],metadata:{senderName:'原发送人'}}),first.id);
    const expected = [
      {chatId:'group-a',chatName:'财务群',senderId:'ou_sender',senderName:'原发送人',messageId:'source-a'},
      {chatId:'group-b',chatName:'group-b',senderId:'ou_sender',senderName:'ou_sender',messageId:'source-b'},
    ];
    for (const restart of [false,true]) {
      if (restart) f.restart();
      const snapshot = f.engine.snapshot('alice',bot.assistant.id).messages;
      const realtime = (await f.api().snapshot({conversationId:bot.assistant.id})).messages;
      const history = await f.api().history({conversationId:bot.assistant.id,before:Number.MAX_SAFE_INTEGER});
      assert.deepEqual(snapshot.map(message=>message.feishuSource),expected);
      assert.deepEqual(realtime,snapshot);
      assert.deepEqual(history,snapshot);
      assert.deepEqual(snapshot.map(message=>message.content),['source-a','source-b']);
      assert.deepEqual(f.engine.feishuBots.projectMessages('child',f.store.messages('alice',undefined,100,bot.assistant.id)).map(message=>message.feishuSource),[undefined,undefined]);
      assert.deepEqual(f.engine.snapshot('alice').messages,[]);
      assert.deepEqual(f.engine.feishuBots.projectMessages('alice',[]),[]);
      assert.equal(snapshot[1].id,second.id);
    }
  } finally { f.close(); }
});

test('来源名称和关系进入持久 contribution，跨群恢复不串源，网页输入撤销当前来源',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    const incoming = event(bot.binding.connection_id!,'context-message','group-a');
    Object.assign(incoming.raw,{parent_id:undefined,root_id:'thread-root',thread_id:'thread'});
    await f.engine.feishuBots.receive(bot.token,incoming);
    await f.engine.feishuBots.tick();
    const row=f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?','context-message')!;
    const command=f.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',row.command_id!)!;
    const payload=JSON.parse(command.payload);
    const context=payload.contextAttachments.find((c:{id:string})=>c.id==='pa:feishu-source');
    const source=JSON.parse(context.content.split('\n\n').at(-1));
    assert.equal(source.chatName,'群名 group-a');
    assert.equal(source.senderName,'原发送人');
    assert.deepEqual(source.reference_scope,{connection_id:bot.binding.connection_id,app_id:bot.binding.app_id});
    assert.equal(source.rootMessageId,'thread-root');
    assert.equal(source.threadId,'thread');
    assert.equal(source.sentAt,incoming.raw.create_time);
    assert.equal(source.replyTarget.messageId,'context-message');
    assert.equal(source.recipient.identity,'bot');
    assert.equal(context.action,'restore');
    assert.equal(context.update_format,'diff');
    assert.equal(JSON.parse(row.converted!).metadata.chatName,'群名 group-a');
    assert.equal(f.engine.snapshot('alice',bot.assistant.id).messages[0].feishuSource?.chatName,'群名 group-a');
    await input(f,bot,'other-group','group-b'); f.restart();
    assert.equal(f.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',row.command_id!)!.payload,command.payload);
    assert.equal(f.engine.snapshot('alice',bot.assistant.id).messages[0].feishuSource?.chatName,'群名 group-a');
    assert.ok(currentFeishuSource([]).some(c=>c.id==='pa:feishu-source'&&c.action==='remove'));
    assert.equal(currentFeishuSource([context]).filter(c=>c.id==='pa:feishu-source').length,1);
  } finally { f.close(); }
});

test('网页原生回答冻结来源撤销，随后飞书输入显式恢复且不改写旧请求',async()=>{
  const f=fixture();
  try {
    const bot=await f.bot();
    const first=await input(f,bot,'native-question-source','group-a');
    f.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-native-source',bot.assistant.id);
    f.store.ledger.prepare(first.command_id!,'native-source-request');
    f.setHistory([{input_request_id:'native-source-request',input_run_id:'native-run',message:{tool_calls:[{id:'native-source-tool'}]}}]);
    const questionId=f.store.insertMessage('alice','assistant','是否继续？',[],{source:bot.assistant.id,askUserQuestion:{toolCallId:'native-source-tool',questions:[{question:'是否继续？',multiSelect:false,options:[{label:'继续',description:''},{label:'停止',description:''}]}],status:'waiting',answer:null}});
    const answer=await f.api().answerQuestion({messageId:questionId,answer:{selections:{0:[0]},custom:{}}});
    const queued=f.store.get<{payload:string}>('SELECT payload FROM commands WHERE kind=? AND json_extract(payload,?)=?','answer','$.messageId',answer.messageId)!;
    assert.deepEqual(JSON.parse(queued.payload).contextAttachments.find((c:{id:string})=>c.id==='pa:feishu-source'),{id:'pa:feishu-source',label:'本条消息的飞书来源',content:'',action:'remove'});
    const next=await input(f,bot,'after-native-answer','group-b');
    const incoming=JSON.parse(f.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',next.command_id!)!.payload).contextAttachments.find((c:{id:string})=>c.id==='pa:feishu-source');
    assert.equal(incoming.action,'restore');
    assert.equal(incoming.update_format,'diff');
    assert.equal(JSON.parse(incoming.content.split('\n\n').at(-1)).chatId,'group-b');
    assert.equal(f.store.get<{payload:string}>('SELECT payload FROM commands WHERE kind=? AND json_extract(payload,?)=?','answer','$.messageId',answer.messageId)!.payload,queued.payload);
  } finally {f.close();}
});

test('来源历史工具按实际执行选择原群而非最新输入，分页和权限失败不转办公连接',async()=>{
  const f=fixture();
  try {
    const bot=await f.bot();
    const first=await input(f,bot,'first','group-a');
    await input(f,bot,'latest','group-b');
    f.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-source',bot.assistant.id);
    f.store.ledger.prepare(first.command_id!,'source-request');
    f.restart();
    const conversation=f.store.conversation(bot.assistant.id)!;
    const tool=conversationTools(f.engine,conversation).find(t=>t.name==='read_feishu_source_messages')!;
    const context={sessionId:'ba-source',executionId:'source-run',requestId:'source-request',signal:new AbortController().signal};
    for (const pageToken of [undefined,'next-page']) {
      const response=await tool.handler(pageToken?{pageToken}:{},context);
      assert.ok(!response.isError,JSON.stringify(response));
      const data=response.structuredContent as {chatId:string;hasMore:boolean;nextPageToken?:string;messages:{content:string}[]};
      assert.equal(data.chatId,'group-a');
      assert.equal(data.hasMore,!pageToken);
      assert.equal(data.nextPageToken,pageToken?undefined:'next-page');
      assert.match(data.messages[0].content,/历史正文/);
    }
    assert.deepEqual(f.reads.map(r=>[r.connection,r.chatId,r.scope,r.pageToken]),[
      [bot.binding.connection_id,'group-a',{connection_id:bot.binding.connection_id,app_id:bot.binding.app_id},undefined],
      [bot.binding.connection_id,'group-a',{connection_id:bot.binding.connection_id,app_id:bot.binding.app_id},'next-page'],
    ]);
    f.failRead(true);
    const denied=await tool.handler({},context);
    assert.equal(denied.isError,true);
    assert.match(JSON.stringify(denied),/APP_PERMISSION_MISSING.*机器人无权/);
    assert.match(JSON.stringify(denied),/99991672/);
    assert.match(JSON.stringify(denied),/im:message.history:readonly/);
    assert.match(JSON.stringify(denied),/机器人.*管理员/);
    assert.doesNotMatch(JSON.stringify(denied),/user_read_group/);
    assert.doesNotMatch(JSON.stringify(denied),/办公.*未连接/);
    assert.deepEqual(f.documents,[]);
    f.failRead(true,'bot');
    const repaired=await tool.handler({},context);
    assert.deepEqual((repaired.structuredContent as {authorization_required:{required_scopes:string[]}}).authorization_required.required_scopes,['im:message:readonly','im:message.group_msg']);
    f.failRead(true,'otherBot');
    const wrongBot=await tool.handler({},context);
    assert.equal((wrongBot.structuredContent as {authorization_required?:unknown}).authorization_required,undefined);
    const readsBeforeWeb=f.reads.length;
    await f.api().send({conversationId:conversation.id,requestId:crypto.randomUUID(),content:'网页追问'});
    const web=f.store.get<{id:string}>("SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1",conversation.id)!;
    f.store.ledger.prepare(web.id,'web-request');
    const unavailable=await tool.handler({},{...context,executionId:'web-run',requestId:'web-request'});
    assert.equal(unavailable.isError,true);
    assert.match(JSON.stringify(unavailable),/没有飞书机器人来源/);
    assert.equal(f.reads.length,readsBeforeWeb,'网页执行不得读取之前的飞书来源');
  } finally { f.close(); }
});

test('名称无权限仍保留准确来源并说明未知；私聊和群聊不混用群名',async()=>{
  const f=fixture();
  try {
    const bot=await f.bot();
    f.failNames(true);
    await f.engine.feishuBots.receive(bot.token,event(bot.binding.connection_id!,'unknown-name'));
    await f.engine.feishuBots.tick();
    const group=f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?','unknown-name')!;
    assert.equal(group.status,'queued');
    const metadata=JSON.parse(group.converted!).metadata;
    assert.equal(metadata.chatName,undefined);
    assert.match(metadata.chatNameError,/群名读取无权限/);
    assert.match(metadata.senderNameError,/姓名不可见/);
    const incoming=event(bot.binding.connection_id!,'private-message','private-chat');
    Object.assign(incoming,{chat_type:'p2p',mentions_bot:false});
    Object.assign(incoming.raw,{chat_type:'p2p',mentions:[]});
    await f.engine.feishuBots.receive(bot.token,incoming); await f.engine.feishuBots.tick();
    const privateInput=f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?','private-message')!;
    const payload=JSON.parse(f.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',privateInput.command_id!)!.payload);
    const context=payload.contextAttachments.find((c:{id:string})=>c.id==='pa:feishu-source');
    const source=JSON.parse(context.content.split('\n\n').at(-1));
    assert.equal(source.chatType,'p2p');
    assert.equal(source.chatName,null);
    assert.equal(source.chatId,'private-chat');
    assert.equal(source.senderId,'ou_sender');
    assert.equal(source.mentionsBot,false);
    assert.equal(source.replyTarget.messageId,'private-message');
  } finally { f.close(); }
});

test('创建响应丢失和并发重试保持原请求；身份隔离及重启保留固定绑定',async()=>{
  const f = fixture();
  try {
    const a = await f.api().createAssistant({name:'小 P'}), b = await f.api().createAssistant({name:'小 Q'});
    const requestId = crypto.randomUUID(); f.loseCreate();
    await assert.rejects(f.api().createFeishuBot({assistantId:a.id,requestId}),/丢失/);
    f.restart();
    const results = await Promise.all([f.api().createFeishuBot({assistantId:a.id,requestId:crypto.randomUUID()}),f.api().createFeishuBot({assistantId:a.id,requestId})]);
    assert.equal(f.remote.size,1); assert.equal(results[0].binding?.connection_id,results[1].binding?.connection_id);
    assert.equal(new Set(f.creates).size,1);
    await assert.rejects(f.api().createFeishuBot({assistantId:b.id,requestId}),/另一连接/);
    await assert.rejects(f.api('child').feishuBot({assistantId:a.id}),/找不到/);
    const child = await f.bot('child');
    assert.notEqual(child.binding.connection_id,results[0].binding?.connection_id);
    await f.api().renameAssistant({id:a.id,name:'改名'});
    assert.equal((await f.api().feishuBot({assistantId:a.id})).binding?.connection_id,results[0].binding?.connection_id);
  } finally { f.close(); }
});

test('超过批次的停用及身份不匹配旧输入和输出不饿死其他 owner 的活跃机器人',async()=>{
  const f = fixture();
  try {
    for (const stopped of ['paused','deleted','disconnected','binding-owner','assistant-owner']) {
      const bot = await f.bot();
      const events = Array.from({length:21},(_,index)=>event(bot.binding.connection_id!,`${stopped}-${index}`));
      await f.engine.feishuBots.receive(bot.token,{events});
      const inputs = f.store.all<BotInput>('SELECT * FROM feishu_bot_inputs WHERE binding_id=?',bot.binding.id);
      for (const row of inputs) f.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE id=?',JSON.stringify({content:row.message_id,attachments:[],metadata:{}}),row.id);
      for (let index=0;index<51;index++) f.store.run('INSERT INTO feishu_bot_outputs(id,owner,input_id,publication_id,part,payload) VALUES(?,?,?,?,?,?)',crypto.randomUUID(),'alice',inputs[0].id,crypto.randomUUID(),0,JSON.stringify({text:'旧输出'}));
      if (stopped === 'paused') f.engine.feishuBots.stop('alice',bot.assistant.id);
      else if (stopped === 'deleted') await f.api().deleteAssistant({id:bot.assistant.id});
      else if (stopped === 'disconnected') f.store.run("UPDATE feishu_bot_bindings SET status='disconnected' WHERE id=?",bot.binding.id);
      else if (stopped === 'binding-owner') f.store.run('UPDATE feishu_bot_bindings SET owner=? WHERE id=?','child',bot.binding.id);
      else f.store.run('UPDATE conversations SET owner=? WHERE id=?','child',bot.assistant.id);
    }
    const blocked = await f.bot();
    const blockedInput = await input(f,blocked,'blocked-message');
    for (let index=0;index<52;index++) f.store.run('INSERT INTO feishu_bot_outputs(id,owner,input_id,publication_id,part,payload,status) VALUES(?,?,?,?,?,?,?)',crypto.randomUUID(),'alice',blockedInput.id,crypto.randomUUID(),0,JSON.stringify({text:'前序失败阻塞的输出'}),index === 0 ? 'failed' : 'pending');
    const active = await f.bot('child');
    const current = await input(f,active,'active-message','active-group');
    assert.equal(current.status,'queued');
    assert.ok(current.command_id);
    publish(f,current,'活跃回复');
    f.restart();
    await f.engine.feishuBots.tick();
    assert.deepEqual(f.sends.map(send=>({owner:send.owner,message:send.message,text:send.text})),[{owner:'child',message:'active-message',text:'活跃回复'}]);
    assert.equal(f.store.get<{count:number}>("SELECT COUNT(*) count FROM feishu_bot_inputs WHERE owner='alice' AND status='pending'")?.count,105);
    assert.equal(f.store.get<{count:number}>("SELECT COUNT(*) count FROM feishu_bot_outputs WHERE owner='alice' AND status='pending'")?.count,306);
    assert.equal(f.store.get<{status:string}>("SELECT status FROM feishu_bot_outputs WHERE owner='child'")?.status,'sent');
  } finally { f.close(); }
});

test('入站先落库，重启去重、多群共享独立会话，暂停及删除不回退主管家',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    await f.engine.feishuBots.receive(bot.token,event(bot.binding.connection_id!,'source-a'));
    assert.equal(f.store.all('SELECT * FROM commands').length,0);
    f.restart();
    assert.deepEqual(await f.engine.feishuBots.receive(bot.token,{...event(bot.binding.connection_id!,'source-a'),delivery_id:'another-delivery'}),{stored:0,duplicates:1,skipped:0});
    const first = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs')!;
    assert.equal(JSON.parse(first.payload).raw.mentions[0].key,'@_user_1');
    f.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE id=?',JSON.stringify({content:'转换后的正文',attachments:[],metadata:{}}),first.id);
    await f.engine.feishuBots.tick();
    const second = await input(f,bot,'source-b','group-b');
    assert.equal(f.store.messages('alice').length,0);
    assert.equal(f.store.messages('alice',undefined,100,bot.assistant.id).length,2);
    assert.equal(f.store.all<{conversation_id:string}>('SELECT conversation_id FROM commands').every(command=>command.conversation_id===second.assistant_id),true);
    await assert.rejects(f.engine.feishuBots.receive(bot.token,{...event(bot.binding.connection_id!,'bad'),app_id:'other'}),/不属于/);
    await f.api().pauseFeishuBot({assistantId:bot.assistant.id});
    await assert.rejects(f.engine.feishuBots.receive(bot.token,event(bot.binding.connection_id!,'paused')),/暂停/);
    assert.equal((await f.engine.feishuBots.receive(bot.token,event(bot.binding.connection_id!,'source-a'))).duplicates,1);
    await f.api().resumeFeishuBot({assistantId:bot.assistant.id});
    await f.api().deleteAssistant({id:bot.assistant.id});
    await assert.rejects(f.engine.feishuBots.receive(bot.token,event(bot.binding.connection_id!,'removed')),/找不到/);
  } finally { f.close(); }
});

test('群交错发布及文件按持久原请求回送；未知发送重启后只查询原回执',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    const first = await input(f,bot,'source-a'), second = await input(f,bot,'source-b','group-b');
    publish(f,first,'A 的结果'); publish(f,second,'B 的结果');
    f.setUnknown(true); await f.engine.feishuBots.tick();
    assert.deepEqual(f.sends.map(send=>send.message),['source-a','source-b']);
    assert.equal(f.sends.every(send=>send.key.length<=50),true);
    f.restart();
    f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0');
    await f.engine.feishuBots.tick();
    assert.equal(f.sends.length,2); assert.equal(f.receipts.length,2);
    assert.equal(f.store.all<{status:string}>('SELECT status FROM feishu_bot_outputs').every(row=>row.status==='sent'),true);
    const file = await f.store.saveFile('alice','结果.txt','text/plain',Buffer.from('文件内容'),first.assistant_id);
    publish(f,first,'',[file]);
    await f.api().pauseFeishuBot({assistantId:bot.assistant.id}); await f.engine.feishuBots.tick();
    assert.equal(f.files.length,0);
    await f.api().resumeFeishuBot({assistantId:bot.assistant.id}); await f.engine.feishuBots.tick();
    assert.equal(f.files[0].chat,'group-a'); assert.equal(f.files[0].connection,bot.binding.connection_id);
    await f.engine.feishuBots.tick(); assert.equal(f.files.length,1);
  } finally { f.close(); }
});

test('原生问题按精确input_request路由；普通输入不答题，引用问题只在原机器人原群回答',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    const first = await input(f,bot,'source-a'), second = await input(f,bot,'source-b','group-b');
    f.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-assistant',bot.assistant.id);
    f.store.ledger.prepare(first.command_id!,'ba-request-a'); f.store.ledger.prepare(second.command_id!,'ba-request-b');
    f.setHistory([{input_request_id:'ba-request-a',input_run_id:'run',message:{tool_calls:[{id:'question-tool'}]}}]);
    const questionId = f.store.insertMessage('alice','assistant','是否继续？',[],{source:bot.assistant.id,askUserQuestion:{toolCallId:'question-tool',questions:[{question:'是否继续？',multiSelect:false,options:[{label:'继续',description:''},{label:'停止',description:''}]}],status:'waiting',answer:null}});
    f.setUnknown(false); await f.engine.feishuBots.tick();
    assert.equal(f.sends[0].message,'source-a');
    assert.match(f.sends[0].text, /继续/); assert.match(f.sends[0].text, /停止/); assert.match(f.sends[0].text, /引用这条问题/);
    await input(f,bot,'ordinary'); assert.equal(f.store.question('alice',questionId)?.status,'waiting');
    const remote = f.store.get<{remote_message_id:string}>('SELECT remote_message_id FROM feishu_bot_outputs WHERE publication_id=?',questionId)!;
    await f.engine.feishuBots.receive(bot.token,{...event(bot.binding.connection_id!,'answer-wrong','group-b'),reply_to_message_id:remote.remote_message_id});
    f.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE message_id=?',JSON.stringify({content:'继续',attachments:[],metadata:{}}),'answer-wrong');
    await f.engine.feishuBots.tick(); assert.equal(f.store.question('alice',questionId)?.status,'waiting');
    await f.engine.feishuBots.receive(bot.token,{...event(bot.binding.connection_id!,'answer-right'),reply_to_message_id:remote.remote_message_id});
    f.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE message_id=?',JSON.stringify({content:'继续',attachments:[],metadata:{}}),'answer-right');
    await f.engine.feishuBots.tick();
    assert.equal(f.store.question('alice',questionId)?.status,'submitting');
    const answer = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?','answer-right')!;
    assert.equal(f.store.get<{kind:string}>('SELECT kind FROM commands WHERE id=?',answer.command_id!)?.kind,'answer');
    f.restart(); await f.engine.feishuBots.tick();
    assert.equal(f.sends.filter(send=>send.message==='source-a').length,1);
  } finally { f.close(); }
});

for (const status of ['submitting','answered'] as const) test(`原生回答提交后来源未接线即重启，${status} 问题恢复原 command 并回原群`,async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    const first = await input(f,bot,'question-source','group-a');
    await input(f,bot,'later-source','group-b');
    f.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-assistant',bot.assistant.id);
    f.store.ledger.prepare(first.command_id!,'ba-question-request');
    f.setHistory([{input_request_id:'ba-question-request',input_run_id:'run',message:{tool_calls:[{id:'crash-question-tool'}]}}]);
    const questionId = f.store.insertMessage('alice','assistant','是否继续？',[],{source:bot.assistant.id,askUserQuestion:{toolCallId:'crash-question-tool',questions:[{question:'是否继续？',multiSelect:false,options:[{label:'继续',description:''}]}],status:'waiting',answer:null}});
    await f.engine.feishuBots.tick();
    const remote = f.store.get<{remote_message_id:string}>('SELECT remote_message_id FROM feishu_bot_outputs WHERE publication_id=?',questionId)!;
    await f.engine.feishuBots.receive(bot.token,{...event(bot.binding.connection_id!,'answer-crash','group-a'),reply_to_message_id:remote.remote_message_id});
    f.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE message_id=?',JSON.stringify({content:'继续',attachments:[],metadata:{}}),'answer-crash');
    const queueAnswer = f.engine.questions.queueAnswer.bind(f.engine.questions);
    f.engine.questions.queueAnswer = async (...args) => {
      await queueAnswer(...args);
      throw new Error('回答已提交，接线前崩溃');
    };
    await f.engine.feishuBots.tick();
    const pending = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?','answer-crash')!;
    assert.equal(pending.status,'pending');
    assert.equal(pending.command_id,null);
    assert.equal(f.store.question('alice',questionId)?.status,'submitting');
    const command = f.store.get<{id:string;kind:string}>("SELECT id,kind FROM commands WHERE owner=? AND json_extract(payload,'$.messageId')=?",'alice',pending.id)!;
    assert.equal(command.kind,'answer');
    if (status === 'answered') f.store.run("UPDATE ask_user_questions SET status='answered' WHERE message_id=?",questionId);
    const publicationId = publish(f,{...pending,command_id:command.id},'回答后的正式结果');
    assert.equal(f.store.get('SELECT id FROM feishu_bot_outputs WHERE publication_id=?',publicationId),undefined);
    f.restart();
    f.store.run('UPDATE feishu_bot_inputs SET next_attempt=0 WHERE id=?',pending.id);
    f.engine.questions.queueAnswer = async () => { throw new Error('恢复不应重新提交回答'); };
    await f.engine.feishuBots.tick();
    const recovered = f.store.get<BotInput & {error:string|null}>('SELECT * FROM feishu_bot_inputs WHERE id=?',pending.id)!;
    assert.equal(recovered.command_id,command.id);
    assert.equal(recovered.status,'queued');
    assert.equal(recovered.error,null);
    assert.equal(f.store.all("SELECT id FROM commands WHERE json_extract(payload,'$.messageId')=?",pending.id).length,1);
    assert.equal(f.store.messages('alice',undefined,100,bot.assistant.id).filter(message=>message.id===pending.id).length,1);
    assert.equal(f.store.question('alice',questionId)?.status,status);
    assert.deepEqual(f.sends.filter(send=>send.message==='answer-crash').map(send=>({owner:send.owner,connection:send.connection,message:send.message,text:send.text})),[{owner:'alice',connection:bot.binding.connection_id,message:'answer-crash',text:'回答后的正式结果'}]);
    assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_bot_outputs WHERE publication_id=?',publicationId)?.status,'sent');
    await f.engine.feishuBots.tick();
    assert.equal(f.sends.filter(send=>send.message==='answer-crash').length,1);
  } finally { f.close(); }
});

test('发送成功响应丢失，重启按原幂等key恢复且不重发', async () => {
  const f = fixture();
  try {
    const bot = await f.bot(), source = await input(f, bot, 'lost-response');
    publish(f, source, '原群结果'); f.loseReply('after');
    await f.engine.feishuBots.tick();
    const output = f.store.get<{id:string;status:string;operation_id:string|null}>('SELECT * FROM feishu_bot_outputs')!;
    assert.equal(output.status, 'unknown'); assert.equal(output.operation_id, null);
    f.restart(); f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0');
    await f.engine.feishuBots.tick();
    assert.deepEqual(f.receipts, [output.id]); assert.equal(f.sends.length, 1);
    assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_bot_outputs')!.status, 'sent');
  } finally { f.close(); }
});

test('登记前失败仅在原key明确NOT_FOUND后重试；查询unknown及网络失败均不重发', async () => {
  const f = fixture();
  try {
    const bot = await f.bot(), source = await input(f, bot, 'unregistered');
    publish(f, source, '结果'); f.loseReply('before');
    await f.engine.feishuBots.tick(); f.restart();
    for (const lookup of ['unknown', 'network', 'normal'] as const) {
      f.setLookup(lookup); f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0');
      await f.engine.feishuBots.tick(); assert.equal(f.sends.length, 1);
      assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_bot_outputs')!.status, lookup === 'normal' ? 'pending' : 'unknown');
    }
    await f.engine.feishuBots.tick();
    assert.equal(f.sends.length, 2); assert.equal(f.sends[0].key, f.sends[1].key);
    assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_bot_outputs')!.status, 'sent');
  } finally { f.close(); }
});

test('文件上传及原消息发送各自响应丢失，重启查询各自原key且不重复上传发送', async () => {
  const f = fixture();
  try {
    const bot = await f.bot(), source = await input(f, bot, 'file-source', 'original-group');
    const file = await f.store.saveFile('alice','结果.txt','text/plain',Buffer.from('文件内容'),source.assistant_id);
    publish(f, source, '', [file]); f.loseUpload();
    await f.engine.feishuBots.tick();
    const output = f.store.get<{id:string;payload:string}>('SELECT * FROM feishu_bot_outputs')!;
    assert.equal(JSON.parse(output.payload).uploadUnknown, true);
    assert.equal(JSON.parse(output.payload).uploadOperationId, undefined);
    f.restart(); f.loseFile(); f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0');
    await f.engine.feishuBots.tick();
    assert.equal(f.files.length, 1); assert.equal(f.files[0].chat, 'original-group');
    f.restart(); f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0');
    await f.engine.feishuBots.tick();
    assert.deepEqual(f.receipts, [`${output.id}:upload`, output.id]);
    assert.equal(f.uploads.length, 1); assert.equal(f.files.length, 1);
    assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_bot_outputs')!.status, 'sent');
    assert.equal(f.store.get<{remote_message_id:string}>('SELECT remote_message_id FROM feishu_bot_outputs')!.remote_message_id, 'remote-file');
  } finally { f.close(); }
});

test('真实转换保留原文mentions；转发瞬时失败不缓存占位，重启后正文实际入队', async () => {
  const f = fixture();
  try {
    const bot = await f.bot();
    await f.engine.feishuBots.receive(bot.token, event(bot.binding.connection_id!, 'plain'));
    await f.engine.feishuBots.tick();
    const plain = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?', 'plain')!;
    assert.equal(plain.status, 'queued');
    assert.match(JSON.parse(plain.converted!).content, /原始正文/);
    assert.equal(JSON.parse(plain.payload).raw.mentions[0].id.open_id, 'ou_bot');
    const forwarded = event(bot.binding.connection_id!, 'forward');
    forwarded.raw.message_type = 'merge_forward'; forwarded.raw.content = '{}';
    f.setForwardFailure(true);
    await f.engine.feishuBots.receive(bot.token, forwarded); await f.engine.feishuBots.tick();
    const failed = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?', 'forward')!;
    assert.equal(failed.converted, null); assert.equal(failed.command_id, null);
    f.restart(); f.setForwardFailure(false); f.store.run('UPDATE feishu_bot_inputs SET next_attempt=0');
    await f.engine.feishuBots.tick();
    const recovered = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE id=?', failed.id)!;
    assert.equal(recovered.status, 'queued'); assert.match(JSON.parse(recovered.converted!).content, /转发子正文/);
    assert.equal(f.store.all('SELECT * FROM commands').length, 2);
  } finally { f.close(); }
});

test('附件瞬时失败恢复；永久超限作为明确缺失内容进入原输入，后续输入可继续', async () => {
  const f = fixture();
  try {
    const bot = await f.bot();
    const fileEvent = event(bot.binding.connection_id!, 'attachment');
    fileEvent.raw.message_type = 'file'; fileEvent.raw.content = JSON.stringify({file_key:'original-file',file_name:'输入.txt'});
    f.setResourceMode('network');
    await f.engine.feishuBots.receive(bot.token, fileEvent); await f.engine.feishuBots.tick();
    assert.equal(f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs')!.converted, null);
    f.restart(); f.setResourceMode('ready'); f.store.run('UPDATE feishu_bot_inputs SET next_attempt=0');
    await f.engine.feishuBots.tick();
    const recovered = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs')!;
    assert.equal(recovered.status, 'queued'); assert.equal(JSON.parse(recovered.converted!).attachments.length, 1);
    const oversized = event(bot.binding.connection_id!, 'oversized');
    oversized.raw.message_type = 'file'; oversized.raw.content = JSON.stringify({file_key:'oversized-file',file_name:'大附件.txt'});
    f.setResourceMode('large');
    await f.engine.feishuBots.receive(bot.token, oversized); await f.engine.feishuBots.tick();
    const partial = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?', 'oversized')!;
    assert.equal(partial.status, 'queued'); assert.match(JSON.parse(partial.converted!).content, /未能读取.*|超过 20 MiB/);
    assert.equal(JSON.parse(partial.converted!).attachments.length, 0);
    assert.equal(f.store.messages('alice',undefined,100,bot.assistant.id).some(message => message.content.includes('未能读取')), true);
    const unsupported = event(bot.binding.connection_id!, 'unsupported');
    unsupported.raw.message_type = 'file'; unsupported.raw.content = JSON.stringify({file_key:'unsupported-file',file_name:'不支持.bin'});
    f.setResourceMode('denied');
    await f.engine.feishuBots.receive(bot.token, unsupported); await f.engine.feishuBots.tick();
    const rejected = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?', 'unsupported')!;
    assert.equal(rejected.status, 'queued'); assert.match(JSON.parse(rejected.converted!).content, /此附件不支持下载/);
    await input(f, bot, 'next-input');
    assert.equal(f.store.all('SELECT * FROM commands').length, 4);
  } finally { f.close(); }
});

test('HTTP推送事务落库失败不ACK，重试整个批次原子保存并按来源消息去重', async () => {
  const f = fixture(), app = Fastify();
  const run = f.store.run.bind(f.store);
  try {
    const bot = await f.bot(); registerPush(app, f.engine);
    const payload = {events:[event(bot.binding.connection_id!, 'batch-a'), event(bot.binding.connection_id!, 'batch-b', 'group-b')]};
    let inserts = 0;
    f.store.run = ((sql: string, ...parameters: (string | number | null)[]) => {
      if (sql.startsWith('INSERT OR IGNORE INTO feishu_bot_inputs') && ++inserts === 2) throw new Error('持久存储暂不可写');
      return run(sql, ...parameters);
    }) as typeof f.store.run;
    const failed = await app.inject({method:'POST',url:`/api/push/feishu-bot/${bot.token}`,payload});
    assert.equal(failed.statusCode, 503); assert.equal(f.store.all('SELECT * FROM feishu_bot_inputs').length, 0);
    f.store.run = run;
    const saved = await app.inject({method:'POST',url:`/api/push/feishu-bot/${bot.token}`,payload});
    assert.equal(saved.statusCode, 200); assert.equal(saved.json().stored, 2);
    const duplicate = await app.inject({method:'POST',url:`/api/push/feishu-bot/${bot.token}`,payload});
    assert.equal(duplicate.statusCode, 200); assert.equal(duplicate.json().duplicates, 2);
    assert.equal(f.store.all('SELECT * FROM commands').length, 0);
  } finally { f.store.run = run; await app.close(); f.close(); }
});

test('文档标题使用同owner既有office scope；缺授权保留链接和明确失败，不发起授权', async () => {
  const f = fixture();
  try {
    const bot = await f.bot('child');
    const message = event(bot.binding.connection_id!, 'document');
    message.raw.content = JSON.stringify({text:'查看 https://example.feishu.cn/sheets/sheet_token'});
    await f.engine.feishuBots.receive(bot.token, message); await f.engine.feishuBots.tick();
    const converted = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?', 'document')!;
    assert.equal(converted.status, 'queued'); assert.match(JSON.parse(converted.converted!).content, /已有办公权限的文档/);
    assert.equal(f.documents[0].owner, 'child'); assert.equal(f.documents[0].connection, 'office-child'); assert.equal(f.documents[0].type, 'sheet');
    f.setOfficeConnected(false);
    const unavailable = event(bot.binding.connection_id!, 'document-unavailable'); unavailable.raw.content = message.raw.content;
    await f.engine.feishuBots.receive(bot.token, unavailable); await f.engine.feishuBots.tick();
    const missing = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?', 'document-unavailable')!;
    assert.equal(missing.status, 'queued'); assert.match(JSON.parse(missing.converted!).content, /https:\/\/example.feishu.cn\/sheets\/sheet_token/);
    assert.match(JSON.parse(missing.converted!).content, /尚无可用的飞书办公连接/); assert.equal(f.documents.length, 1);
  } finally { f.close(); }
});

for (const stage of ['send','upload'] as const) test(`${stage}权限拒绝保留原请求；补权成功后按原key恢复`, async () => {
  const f = fixture();
  try {
    const bot = await f.bot(), source = await input(f, bot, 'permission-source');
    if (stage === 'send') { publish(f, source, '原请求结果'); f.rejectReply('APP_PERMISSION_MISSING'); }
    else {
      const file = await f.store.saveFile('alice','结果.txt','text/plain',Buffer.from('文件内容'),source.assistant_id);
      publish(f, source, '', [file]); f.rejectUpload('APP_PERMISSION_MISSING');
    }
    await f.engine.feishuBots.tick();
    if (stage === 'send') {
      f.restart(); f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0');
      await f.engine.feishuBots.tick();
    }
    const blocked = f.store.get<{id:string;status:string;payload:string;error:string}>('SELECT * FROM feishu_bot_outputs')!;
    assert.equal(blocked.status, 'failed'); assert.equal(JSON.parse(blocked.payload).authorizationBlocked, stage);
    assert.match(blocked.error, /权限尚未补齐/);
    await f.engine.feishuBots.tick();
    assert.equal(stage==='send'?f.sends.length:f.uploads.length, 1);
    f.rejectReply(); f.rejectUpload();
    await f.api().authorizeFeishuBot({assistantId:bot.assistant.id,action:'permissions'});
    await f.engine.feishuBots.tick();
    assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_bot_outputs')!.status, 'sent');
    assert.deepEqual(stage==='send'?f.sends.map(send=>send.key):f.uploads,[stage==='send'?blocked.id:`${blocked.id}:upload`,stage==='send'?blocked.id:`${blocked.id}:upload`]);
  } finally { f.close(); }
});

test('非权限永久拒绝即使check成功也不盲目重发', async () => {
  const f = fixture();
  try {
    const bot = await f.bot(), source = await input(f, bot, 'rejected-source');
    publish(f, source, '结果'); f.rejectReply('RECIPIENT_NOT_FOUND');
    await f.engine.feishuBots.tick(); f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0');
    await f.engine.feishuBots.tick();
    await f.api().authorizeFeishuBot({assistantId:bot.assistant.id,action:'check'});
    await f.engine.feishuBots.tick();
    assert.equal(f.sends.length,1); assert.equal(f.store.get<{status:string}>('SELECT status FROM feishu_bot_outputs')!.status, 'failed');
  } finally { f.close(); }
});

test('上海机器人创建重试不改时区，普通输入和原生回答重启后使用冻结的接收日期',async()=>{
  const previousTimeZone = process.env.TZ;
  process.env.TZ = 'UTC';
  const f = fixture();
  try {
    const assistant = await f.api().createAssistant({name:'上海助理'});
    const requestId = crypto.randomUUID();
    f.loseCreate();
    await assert.rejects(f.api().createFeishuBot({assistantId:assistant.id,requestId,timeZone:'Asia/Shanghai'}),/丢失/);
    f.restart();
    await f.api().createFeishuBot({assistantId:assistant.id,requestId,timeZone:'UTC'});
    await f.api().createFeishuBot({assistantId:assistant.id,requestId:crypto.randomUUID(),timeZone:'America/Los_Angeles'});
    const binding = f.engine.feishuBots.binding('alice',assistant.id)!;
    assert.equal(binding.time_zone,'Asia/Shanghai');
    assert.equal(f.remote.size,1);
    assert.equal(new Set(f.creates).size,1);
    await f.api().authorizeFeishuBot({assistantId:assistant.id,action:'finish'});
    const token = f.store.decrypt(binding.token_secret);
    const receivedAt = '2026-11-09T16:30:00.000Z';
    const expected = {timeZone:'Asia/Shanghai',receivedAt};
    const commandTime = (messageId: string) => {
      const command = f.store.get<{payload:string}>("SELECT payload FROM commands WHERE owner=? AND conversation_id=? AND json_extract(payload,'$.messageId')=?",'alice',assistant.id,messageId)!;
      const payload = JSON.parse(command.payload) as {timeZone?:string;receivedAt?:string;contextAttachments:{id:string}[]};
      assert.equal(payload.contextAttachments.some(context=>context.id==='pa:input-time'),false);
      return [{timeZone:payload.timeZone,receivedAt:payload.receivedAt}];
    };
    await f.engine.feishuBots.receive(token,event(binding.connection_id!,'shanghai-input'));
    f.store.run('UPDATE feishu_bot_inputs SET received_at=?,converted=? WHERE message_id=?',receivedAt,JSON.stringify({content:'今天的工作',attachments:[],metadata:{}}),'shanghai-input');
    const source = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?','shanghai-input')!;
    assert.equal(source.time_zone,'Asia/Shanghai');
    assert.equal(source.command_id,null);
    f.restart();
    await f.engine.feishuBots.tick();
    const queued = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE id=?',source.id)!;
    assert.equal(queued.status,'queued');
    assert.deepEqual(commandTime(source.id),[expected]);
    f.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-shanghai-assistant',assistant.id);
    f.store.ledger.prepare(queued.command_id!,'ba-shanghai-request');
    f.setHistory([{input_request_id:'ba-shanghai-request',input_run_id:'run',message:{tool_calls:[{id:'shanghai-question-tool'}]}}]);
    const questionId = f.store.insertMessage('alice','assistant','今天继续吗？',[],{source:assistant.id,askUserQuestion:{toolCallId:'shanghai-question-tool',questions:[{question:'今天继续吗？',multiSelect:false,options:[{label:'继续',description:''}]}],status:'waiting',answer:null}});
    await f.engine.feishuBots.tick();
    const remote = f.store.get<{remote_message_id:string}>('SELECT remote_message_id FROM feishu_bot_outputs WHERE publication_id=?',questionId)!;
    await f.engine.feishuBots.receive(token,{...event(binding.connection_id!,'shanghai-answer'),reply_to_message_id:remote.remote_message_id});
    f.store.run('UPDATE feishu_bot_inputs SET received_at=?,converted=? WHERE message_id=?',receivedAt,JSON.stringify({content:'今天继续',attachments:[],metadata:{}}),'shanghai-answer');
    const answer = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?','shanghai-answer')!;
    assert.equal(answer.time_zone,'Asia/Shanghai');
    assert.equal(answer.command_id,null);
    f.restart();
    await f.engine.feishuBots.tick();
    assert.equal(f.store.question('alice',questionId)?.status,'submitting');
    assert.equal(f.store.get<{kind:string}>("SELECT kind FROM commands WHERE json_extract(payload,'$.messageId')=?",answer.id)?.kind,'answer');
    assert.deepEqual(commandTime(answer.id),[expected]);
    assert.deepEqual(commandTime(source.id),[expected]);
  } finally {
    f.close();
    if (previousTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimeZone;
  }
});

test('断开成功响应丢失，SQLite重启保留未知错误直到明确原连接不存在后允许重新创建',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    f.setDisconnectFailure('after');
    await assert.rejects(f.api().disconnectFeishuBot({assistantId:bot.assistant.id}),/响应丢失/);
    f.restart();
    for (const failure of ['network','route404','wrongScope','unscoped','other404'] as const) {
      f.setDisconnectFailure(failure);
      f.store.run('UPDATE feishu_bot_bindings SET next_attempt=0 WHERE id=?',bot.binding.id);
      await f.engine.feishuBots.tick();
      const pending = f.engine.feishuBots.binding('alice',bot.assistant.id)!;
      assert.equal(pending.status,'paused',failure);
      assert.equal(pending.pending_action,'disconnect',failure);
      assert.ok(pending.error,failure);
      assert.equal(pending.bound,1,failure);
    }
    f.setDisconnectFailure(undefined);
    f.store.run('UPDATE feishu_bot_bindings SET next_attempt=0 WHERE id=?',bot.binding.id);
    await f.engine.feishuBots.tick();
    const completed = f.engine.feishuBots.binding('alice',bot.assistant.id)!;
    assert.equal(completed.status,'disconnected');
    assert.equal(completed.pending_action,null);
    assert.equal(completed.bound,0);
    assert.equal(completed.error,null);
    const replacement = await f.api().createFeishuBot({assistantId:bot.assistant.id,requestId:crypto.randomUUID()});
    assert.notEqual(replacement.binding?.connection_id,bot.binding.connection_id);
    assert.equal(replacement.binding?.status,'connecting');
  } finally { f.close(); }
});

test('交互断开仅接受原连接scope的NOT_FOUND并清理持久pending_action',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    f.setDisconnectFailure('wrongScope');
    await assert.rejects(f.api().disconnectFeishuBot({assistantId:bot.assistant.id}));
    assert.equal(f.engine.feishuBots.binding('alice',bot.assistant.id)?.pending_action,'disconnect');
    f.setDisconnectFailure('scoped');
    const result = await f.api().disconnectFeishuBot({assistantId:bot.assistant.id});
    assert.equal(result.binding?.status,'disconnected');
    assert.equal(f.engine.feishuBots.binding('alice',bot.assistant.id)?.pending_action,null);
    assert.equal(f.engine.feishuBots.binding('alice',bot.assistant.id)?.error,null);
  } finally { f.close(); }
});

test('长文本按UTF8字节固定分片，SQLite重启恢复原key且正文完整并最后回原群附件',async()=>{
  const f = fixture();
  try {
    const bot = await f.bot();
    const source = await input(f,bot,'long-source','group-a');
    await input(f,bot,'newer-other-group','group-b');
    const text = '汉😀"引号"\\路径\n'.repeat(10000);
    assert.ok(Buffer.byteLength(text,'utf8')>180000);
    const file = await f.store.saveFile('alice','长正文附件.txt','text/plain',Buffer.from('文件内容'),source.assistant_id);
    const publicationId = publish(f,source,text,[file]);
    f.loseReply('after');
    await f.engine.feishuBots.tick();
    type Output = {id:string;part:number;status:string;payload:string};
    const outputs = () => f.store.all<Output>('SELECT id,part,status,payload FROM feishu_bot_outputs WHERE publication_id=? ORDER BY part',publicationId);
    const original = outputs();
    assert.ok(original.length>3);
    assert.deepEqual(original.map(row=>row.part),original.map((_,index)=>index));
    assert.equal(original[0].status,'unknown');
    assert.equal(f.sends.length,1);
    assert.equal(f.files.length,0);
    assert.equal(original.slice(0,-1).map(row=>JSON.parse(row.payload).text).join(''),text);
    assert.deepEqual(JSON.parse(original.at(-1)!.payload),{fileId:file.id});
    f.restart();
    f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0 WHERE publication_id=?',publicationId);
    f.setLookup('unknown');
    await f.engine.feishuBots.tick();
    assert.equal(outputs()[0].status,'unknown');
    assert.equal(f.sends.length,1);
    assert.equal(f.files.length,0);
    f.setLookup('normal');
    f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0 WHERE publication_id=?',publicationId);
    await f.engine.feishuBots.tick();
    assert.ok(f.receipts.includes(original[0].id));
    assert.equal(outputs()[0].status,'sent');
    assert.equal(f.sends.length,1);
    f.loseFile();
    for (let tick=0;tick<original.length && !f.files.length;tick++) {
      if (outputs().slice(0,-1).some(row=>row.status!=='sent')) assert.equal(f.files.length,0);
      await f.engine.feishuBots.tick();
    }
    assert.equal(f.files.length,1);
    assert.equal(outputs().at(-1)!.status,'unknown');
    assert.ok(outputs().slice(0,-1).every(row=>row.status==='sent'));
    assert.equal(f.sends.map(send=>send.text).join(''),text);
    assert.ok(f.sends.every(send=>send.owner==='alice' && send.connection===bot.binding.connection_id && send.message==='long-source' && !send.text.includes('\uFFFD')));
    assert.deepEqual(f.sends.map(send=>send.key),original.slice(0,-1).map(row=>row.id));
    assert.deepEqual(f.files,[{owner:'alice',connection:bot.binding.connection_id,chat:'group-a',key:original.at(-1)!.id}]);
    f.restart();
    f.store.run('UPDATE feishu_bot_outputs SET next_attempt=0 WHERE publication_id=?',publicationId);
    await f.engine.feishuBots.tick();
    assert.ok(f.receipts.includes(original.at(-1)!.id));
    assert.deepEqual(outputs().map(row=>row.id),original.map(row=>row.id));
    assert.ok(outputs().every(row=>row.status==='sent'));
    await f.engine.feishuBots.tick();
    assert.equal(f.sends.length,original.length-1);
    assert.equal(f.files.length,1);
    assert.equal(f.store.message('alice',publicationId).content,text);
  } finally { f.close(); }
});

test('卡片点击绑定原回执、会话和收件人，重复投递不重复回答',async()=>{
 const f=fixture();try{
  const bot=await f.bot();const source=await input(f,bot,'card-source');
  f.store.run('UPDATE conversations SET ba_id=? WHERE id=?','ba-card',bot.assistant.id);
  f.store.ledger.prepare(source.command_id!,'card-request');
  f.setHistory([{input_request_id:'card-request',input_run_id:'card-run',message:{tool_calls:[{id:'card-tool'}]}}]);
  const question=f.store.insertMessage('alice','assistant','**请选择**',[],{source:bot.assistant.id,askUserQuestion:{toolCallId:'card-tool',questions:[{question:'请选择',options:[{label:'继续',description:''}],multiSelect:false}],status:'waiting',answer:null}});
  await f.engine.feishuBots.tick();
  const output=f.store.get<{remote_message_id:string;payload:string}>('SELECT * FROM feishu_bot_outputs WHERE publication_id=?',question)!;
  assert.deepEqual(JSON.parse(output.payload).question,{id:question,options:[{id:'0',label:'继续'}]});
  assert.equal(JSON.parse(output.payload).card_callback_enabled,false);
  const click={type:'card.action.trigger',platform:'feishu',recipient_type:'bot',...{connection_id:source.connection_id,app_id:source.app_id},message_id:'card-action:event-click',delivery_id:'delivery-click',chat_id:source.chat_id,sender_id:'ou_stranger',content:'继续',reply_to_message_id:output.remote_message_id,reference_scope:{connection_id:source.connection_id,app_id:source.app_id},action:{event_id:'event-click',message_id:output.remote_message_id,question_id:question,option_id:'0',label:'继续'}};
  await assert.rejects(f.engine.feishuBots.receive(bot.token,{...click,chat_id:'other-chat'}),/原提问/);
  await f.engine.feishuBots.receive(bot.token,click);await f.engine.feishuBots.tick();
  assert.equal(f.store.question('alice',question)?.status,'waiting');
  click.message_id='card-action:event-owner';click.delivery_id='delivery-owner';click.action.event_id='event-owner';click.sender_id='ou_sender';
  await f.engine.feishuBots.receive(bot.token,click);await f.engine.feishuBots.tick();
  assert.equal(f.store.question('alice',question)?.status,'submitting');
  assert.equal((await f.engine.feishuBots.receive(bot.token,click)).duplicates,1);
  const answer=f.store.get<{payload:string}>("SELECT payload FROM commands WHERE kind='answer'")!;
  assert.deepEqual(JSON.parse(answer.payload).answer,{selections:{0:[0]},custom:{}});
 }finally{f.close()}
});

const disconnectedOffice = { phase: 'disconnected', error: { code: 'CONNECTION_NOT_FOUND' } };
const failedOffice = { phase: 'ready', connection_id: 'office', error: { code: 'UPSTREAM_FAILURE' } };
function privateEvent(connection: string, id: string, sender = 'ou_sender') {
  const input = event(connection,id,'oc_private');
  return {...input, chat_type:'p2p', sender_id:sender,
    raw:{...input.raw,chat_type:'p2p'},
    raw_event:{...input.raw_event,event:{...input.raw_event.event,sender:{sender_type:'user',sender_id:{open_id:sender}}}}};
}

test('仅绑机器人继续接收，机器人本人优先于同应用办公授权', async () => {
  const f = fixture();
  try {
    const bot = await f.bot();
    const connection = bot.binding.connection_id!;
    const view = f.remote.get(connection)!;
    for (const [id, office, botOwner, expected] of [
      ['disconnected', disconnectedOffice, undefined, false],
      ['other-app', {phase:'ready',connection_id:'office',app_id:'other',owner_open_id:'ou_sender'}, undefined,false],
      ['no-owner', {phase:'ready',connection_id:'office',app_id:view.app_id}, undefined,false],
      ['bot-owner', failedOffice, 'ou_sender',true],
      ['bot-external', {phase:'ready',connection_id:'office',app_id:view.app_id,owner_open_id:'ou_sender'}, 'ou_other',false],
      ['office-owner', {phase:'ready',connection_id:'office',app_id:view.app_id,owner_open_id:'ou_sender'}, undefined,true],
    ] as const) {
      f.setOffice(() => office);
      f.remote.set(connection,{...view,owner_open_id:botOwner});
      f.officeReads.length = 0;
      await f.engine.feishuBots.receive(bot.token,privateEvent(connection,id));
      await f.engine.feishuBots.tick();
      const row = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?',id)!;
      assert.equal(row.status,'queued',id);
      const payload = JSON.parse(f.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',row.command_id!)!.payload);
      assert.equal(payload.ownerInput,expected,id);
      assert.equal(payload.messageId,row.id);
      assert.equal(f.officeReads.length,botOwner ? 0 : 1);
    }
  } finally { f.close(); }
});

test('办公授权失败六次持久结案，并让暂态恢复的原输入和后续输入继续', async () => {
  const f = fixture();
  try {
    const bot = await f.bot();
    const connection = bot.binding.connection_id!;
    const original = privateEvent(connection,'fail-six');
    f.store.db.exec('ALTER TABLE feishu_bot_inputs DROP COLUMN attempts');
    f.restart();
    const row = () => f.store.get<BotInput & { next_attempt:number; error:string }>('SELECT * FROM feishu_bot_inputs WHERE message_id=?',original.message_id)!;
    await f.engine.feishuBots.receive(bot.token,original);
    const originalId = row().id;
    for (let n = 1; n <= 6; n++) {
      f.setOffice(() => {
        if (n === 1) throw new BladeApiError(new Response('',{status:503}));
        return failedOffice;
      });
      f.store.run('UPDATE feishu_bot_inputs SET next_attempt=0 WHERE id=?',originalId);
      const before = Date.now();
      await f.engine.feishuBots.tick();
      const current = row();
      assert.equal(current.id,originalId);
      assert.equal(current.command_id,null);
      assert.equal(current.attempts,n);
      if (n < 6) {
        assert.equal(current.status,'pending');
        assert.ok(current.next_attempt >= before + [5000,10000,20000,40000,60000][n-1]);
      } else {
        assert.equal(current.status,'failed_unverified');
        assert.match(current.error,/未交给助理/);
        assert.ok(f.store.get("SELECT sequence FROM events WHERE owner='alice' AND kind='feishu-bot'"));
      }
    }
    f.restart();
    assert.equal(row().status,'failed_unverified');
    const calls = f.officeReads.length;
    await f.engine.feishuBots.tick();
    assert.equal(f.officeReads.length,calls);
    const binding = await f.engine.feishuBots.read('alice',bot.assistant.id);
    assert.match(binding.binding?.error ?? '',/未交给助理/);

    await f.engine.feishuBots.receive(bot.token,privateEvent(connection,'recovers'));
    let abort: AbortSignal | undefined;
    f.setOffice((_owner,signal) => { abort=signal; return new Promise(() => {}); });
    await f.engine.feishuBots.tick();
    assert.equal(abort?.aborted,true);
    const pending = f.store.get<BotInput>("SELECT * FROM feishu_bot_inputs WHERE message_id='recovers'")!;
    assert.equal(pending.status,'pending');
    f.setOffice(() => ({phase:'ready',connection_id:'office',app_id:bot.binding.app_id,owner_open_id:'ou_sender'}));
    f.store.run('UPDATE feishu_bot_inputs SET next_attempt=0 WHERE id=?',pending.id);
    await f.engine.feishuBots.tick();
    const recovered = f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE id=?',pending.id)!;
    const command = JSON.parse(f.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?',recovered.command_id!)!.payload);
    assert.equal(command.messageId,pending.id);
    assert.equal(command.ownerInput,true);
    assert.equal(f.store.messages('alice',undefined,100,bot.assistant.id).filter(message=>message.id===pending.id).length,1);
  } finally { f.close(); }
});

test('积压用户授权挂起时，其他用户、群聊、原收件人回答和待发布消息继续', async () => {
  const f = fixture();
  try {
    const bot = await f.bot();
    f.store.saveUser({id:'bob',name:'Bob',avatar:null},'token-bob');
    const other = await f.bot('bob');
    const connection = bot.binding.connection_id!;
    const source = await input(f,bot,'question-origin');
    f.store.run("UPDATE conversations SET ba_id='ba-assistant' WHERE id=?",bot.assistant.id);
    f.store.ledger.prepare(source.command_id!,'question-request');
    f.setHistory([{input_request_id:'question-request',input_run_id:'run',message:{tool_calls:[{id:'input-question'},{id:'publish-question'}]}}]);
    const makeQuestion = (toolCallId: string) => f.store.insertMessage('alice','assistant','是否继续？',[],{source:bot.assistant.id,askUserQuestion:{toolCallId,questions:[{question:'是否继续？',multiSelect:false,options:[{label:'继续',description:''}]}],status:'waiting',answer:null}});
    const question = makeQuestion('input-question');
    await f.engine.feishuBots.tick();
    const remote = f.store.get<{remote_message_id:string}>('SELECT remote_message_id FROM feishu_bot_outputs WHERE publication_id=?',question)!.remote_message_id;
    const publication = makeQuestion('publish-question');
    const external = event(connection,'group-continues');
    const answer = {...event(connection,'answer-continues'),reply_to_message_id:remote};
    await f.engine.feishuBots.receive(bot.token,{events:[...Array.from({length:25},(_,i)=>privateEvent(connection,`private-${i}`)),external,answer]});
    await f.engine.feishuBots.receive(other.token,privateEvent(other.binding.connection_id!,'other-continues'));
    f.store.run('UPDATE feishu_bot_inputs SET converted=? WHERE message_id=?',JSON.stringify({content:'继续',attachments:[],metadata:{}}),answer.message_id);
    let release!: () => void;
    const blocked = new Promise(resolve => { release = () => resolve(failedOffice); });
    f.setOffice(owner => owner === 'alice' ? blocked : disconnectedOffice);
    f.officeReads.length = 0;
    const ticking = f.engine.feishuBots.tick();
    try {
      const deadline = Date.now() + 1000;
      const queued = (id: string) => f.store.get<BotInput>('SELECT * FROM feishu_bot_inputs WHERE message_id=?',id)?.status === 'queued';
      while (Date.now() < deadline && !(queued(external.message_id) && queued(answer.message_id) && queued('other-continues')
        && f.store.get("SELECT id FROM feishu_bot_outputs WHERE publication_id=? AND status='sent'",publication))) {
        await new Promise(resolve => setTimeout(resolve,5));
      }
      assert.ok(queued(external.message_id));
      assert.ok(queued(answer.message_id));
      assert.ok(queued('other-continues'));
      assert.ok(f.store.get("SELECT id FROM feishu_bot_outputs WHERE publication_id=? AND status='sent'",publication));
      assert.equal(f.store.question('alice',question)?.status,'submitting');
      assert.deepEqual([...f.officeReads].sort(),['alice','bob']);
    } finally { release(); await ticking; }
  } finally { f.close(); }
});

test('办公授权重试期间网页结案后，原飞书回复不会变成普通消息', async () => {
  const f = fixture();
  try {
    const bot = await f.bot();
    const connection = bot.binding.connection_id!;
    const source = await input(f,bot,'privileged-question-origin');
    f.store.run("UPDATE commands SET payload=json_set(payload,'$.ownerInput',json('true')) WHERE id=?",source.command_id!);
    f.store.run("UPDATE conversations SET ba_id='ba-assistant' WHERE id=?",bot.assistant.id);
    f.store.ledger.prepare(source.command_id!,'question-request');
    f.setHistory([{input_request_id:'question-request',input_run_id:'run',message:{tool_calls:[{id:'question-tool'}]}}]);
    const question = f.store.insertMessage('alice','assistant','是否继续？',[],{source:bot.assistant.id,askUserQuestion:{toolCallId:'question-tool',questions:[{question:'是否继续？',multiSelect:false,options:[{label:'继续',description:''}]}],status:'waiting',answer:null}});
    await f.engine.feishuBots.tick();
    const remote = f.store.get<{remote_message_id:string}>('SELECT remote_message_id FROM feishu_bot_outputs WHERE publication_id=?',question)!.remote_message_id;
    await f.engine.feishuBots.receive(bot.token,{...event(connection,'late-answer'),reply_to_message_id:remote});
    f.setOffice(() => failedOffice);
    await f.engine.feishuBots.tick();
    const row = () => f.store.get<BotInput>("SELECT * FROM feishu_bot_inputs WHERE message_id='late-answer'")!;
    assert.equal(row().attempts,1);
    await f.engine.questions.queueAnswer('alice',question,{selections:{},custom:{0:'网页回答'}});
    f.store.run('UPDATE feishu_bot_inputs SET next_attempt=0 WHERE id=?', row().id);
    const calls = f.officeReads.length;
    await f.engine.feishuBots.tick();
    assert.equal(f.officeReads.length,calls);
    assert.equal(row().status,'rejected');
    assert.equal(row().command_id,null);
    assert.ok(!f.store.messages('alice',undefined,100,bot.assistant.id).some(message=>message.id===row().id));
  } finally { f.close(); }
});
