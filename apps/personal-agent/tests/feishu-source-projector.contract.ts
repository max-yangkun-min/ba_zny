// Explicit cross-language regression: pnpm exec tsx tests/feishu-source-projector.contract.ts
// Uses PA's real producer and BA's real projector; no runner or remote service is mocked as E2E.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentFeishuSource, feishuSourceContext } from '../server/feishu-source.js';
import type { BotInput } from '../server/feishu-bots.js';

const ba = fileURLToPath(new URL('../../../ba', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'pa-feishu-projector-'));
const source = (id: string, chat: string) => {
  const input: BotInput = { id, owner: 'owner', binding_id: 'binding', assistant_id: 'assistant', connection_id: 'bot', app_id: 'cli_bot', chat_id: chat,
    message_id: `om_${id}`, payload: JSON.stringify({ chat_type: 'group', sender_id: 'ou_sender' }), received_at: '2026-11-11T08:00:00Z', time_zone: 'Asia/Shanghai', converted: null, command_id: id, status: 'queued' };
  return feishuSourceContext(input, { content: '消息正文', attachments: [], metadata: { messageId: input.message_id, messageType: 'text', chatId: chat, chatType: 'group',
    senderId: 'ou_sender', senderName: '发送人', senderType: 'user', createTime: '1794384000000', updateTime: '1794384000000', mentions: [],
    chatName: chat, chatNameError: undefined, senderNameError: undefined, unavailable: [] } });
};
const a = currentFeishuSource([source('a', 'group-a')]);
const web = currentFeishuSource([]);
const b = currentFeishuSource([source('b', 'group-b')]);
const c = currentFeishuSource([source('c', 'group-c')]);
const cases = [
  { name: 'first-feishu', request: 'a', attachments: a, records: 1, reason: 'initial', format: 'snapshot' },
  { name: 'deduplicate-first', request: 'a', attachments: a, records: 0 },
  { name: 'web-removes-source', request: 'web', attachments: web, records: 1, reason: 'removed' },
  { name: 'old-feishu-retry-after-removal-stays-removed', request: 'a', attachments: a, records: 0 },
  { name: 'next-feishu-restores-source', request: 'b', attachments: b, records: 1, reason: 'restored', format: 'snapshot' },
  { name: 'deduplicate-restored', request: 'b', attachments: b, records: 0 },
  { name: 'next-group-keeps-diff', request: 'c', attachments: c, records: 1, reason: 'changed', format: 'diff' },
  { name: 'old-web-retry-keeps-new-source', request: 'web', attachments: web, records: 0 },
  { name: 'old-feishu-retry-keeps-new-source', request: 'a', attachments: a, records: 0 },
  { name: 'native-web-answer-removes-source', request: 'web-answer', attachments: currentFeishuSource([]), records: 1, reason: 'removed' },
  { name: 'old-feishu-retry-after-answer-stays-removed', request: 'c', attachments: c, records: 0 },
  { name: 'feishu-after-native-answer-restores', request: 'd', attachments: currentFeishuSource([source('d', 'group-d')]), records: 1, reason: 'restored', format: 'snapshot' },
];
try {
  const fixture = join(directory, 'cases.json');
  writeFileSync(fixture, JSON.stringify(cases));
  const testFile = join(directory, 'source_contract_test.go');
  writeFileSync(testFile, `package serverapi_test
import (
 "encoding/json"
 "os"
 "testing"
 "github.com/blade-hq/blade-agent/ba/internal/host/sessions"
 projector "github.com/blade-hq/blade-agent/ba/internal/runner/context"
 "github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)
func TestPAFeishuSourceProducerRestoreContract(t *testing.T) {
 raw,err:=os.ReadFile(${JSON.stringify(fixture)});if err!=nil{t.Fatal(err)}
 var cases []struct{Name string; Request string; Attachments []json.RawMessage; Records int; Reason string; Format string}
 if err=json.Unmarshal(raw,&cases);err!=nil{t.Fatal(err)}
 history:=sessions.History{}
 for _,c:=range cases {
  input,_:=json.Marshal(map[string]any{"client_request_id":c.Request,"context_attachments":c.Attachments})
  records,err:=projector.Project(serverapi.ApplicationAttachmentAtoms(input),history)
  if err!=nil||len(records)!=c.Records{t.Fatalf("%s: records=%d want=%d error=%v",c.Name,len(records),c.Records,err)}
  for _,record:=range records {
   var data map[string]any
   if err=json.Unmarshal(record.Extra["data"],&data);err!=nil{t.Fatal(err)}
   format,_:=data["update_format"].(string)
   if data["reason"]!=c.Reason||format!=c.Format{t.Fatalf("%s: reason=%v format=%v",c.Name,data["reason"],data["update_format"])}
   record.ParentID=history.ActiveBranch;history.Entries=append(history.Entries,record);history.ActiveBranch=record.ID
  }
  t.Logf("%s: records=%d reason=%s format=%s",c.Name,len(records),c.Reason,c.Format)
 }
}
`);
  const overlay = join(directory, 'overlay.json');
  writeFileSync(overlay, JSON.stringify({ Replace: { [resolve(ba, 'internal/runner/serverapi/zz_pa_feishu_source_contract_test.go')]: testFile } }));
  const result = spawnSync('go', ['test', '-overlay', overlay, './internal/runner/serverapi', '-run', '^TestPAFeishuSourceProducerRestoreContract$', '-count=1', '-v'], { cwd: ba, encoding: 'utf8', timeout: 60000 });
  process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '');
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'PA-produced source/remove/restore must pass the actual Go projector');
} finally { rmSync(directory, { recursive: true, force: true }); }
