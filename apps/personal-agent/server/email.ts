import { randomBytes, randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import { hash } from './store.js';

export const EMAIL_DOMAIN = 'agent-mail.bladeai.site';
export const EMAIL_FOOTER = '本邮件由 bladeai.com.cn 的智能体根据用户要求发送，内容不代表 bladeai.com.cn 官方立场。';
export interface EmailAttachment { filename: string; content: string; content_type: string }
export interface EmailInput { requestId: string; to: string[]; subject: string; body: string; html?: string }
interface Settings { enabled: boolean; apiKey: string }
interface Payload { apiKey: string; key: string; message: Record<string, unknown> }
interface Delivery { digest: string; payload: string; created_at: number; provider_id: string | null; status: string }
class EmailRejected extends Error {}

/** PA owns identities and receipts; only this server-side module knows the provider key. */
export class EmailService {
  private pending = new Map<string, Promise<Record<string, unknown>>>();
  constructor(private store: Store, private fetcher: typeof fetch = fetch, private clock = Date.now, private refreshProfile: (owner: string) => Promise<unknown> = async () => {}) {}
  private settings(): Settings {
    const row = this.store.get<{ value: string }>('SELECT value FROM email_settings WHERE id=1');
    return row ? JSON.parse(this.store.decrypt(row.value)) : { enabled: false, apiKey: '' };
  }
  configuration() {
    const settings = this.settings();
    return { enabled: settings.enabled, keyConfigured: !!settings.apiKey, domain: EMAIL_DOMAIN };
  }
  configure(enabled: boolean, apiKey?: string) {
    const settings = { enabled, apiKey: apiKey ?? this.settings().apiKey };
    if (enabled && !settings.apiKey) throw new Error('请先填写邮件服务密钥');
    this.store.run('INSERT INTO email_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', this.store.encrypt(JSON.stringify(settings)));
    return this.configuration();
  }
  async identity(owner: string) {
    await this.refreshProfile(owner);
    let row = this.store.get<{ address: string }>('SELECT address FROM email_identities WHERE owner=?', owner);
    if (!row) {
      this.store.run('INSERT INTO email_identities VALUES(?,?)', owner, `agent-${randomBytes(8).toString('hex')}@${EMAIL_DOMAIN}`);
      row = this.store.get<{ address: string }>('SELECT address FROM email_identities WHERE owner=?', owner)!;
    }
    const name = this.store.profile(owner).name.replace(/[\r\n<>"\\]/g, '').slice(0, 80).trim();
    return { address: row.address, name: name ? `${name}的助手` : '我的助手' };
  }
  private row(owner: string, requestId: string) {
    return this.store.get<Delivery>('SELECT * FROM email_deliveries WHERE owner=? AND request_id=?', owner, requestId);
  }
  async send(owner: string, input: EmailInput, resolveAttachments: () => Promise<EmailAttachment[]>, guard: () => void): Promise<Record<string, unknown>> {
    guard();
    const digest = hash(JSON.stringify(input));
    const key = `${owner}:${input.requestId}`;
    const previous = this.pending.get(key);
    if (previous) { await previous; return this.send(owner, input, resolveAttachments, guard); }
    const work = this.submit(owner, input, digest, resolveAttachments, guard);
    this.pending.set(key, work);
    try { return await work; } finally { this.pending.delete(key); }
  }
  private async submit(owner: string, input: EmailInput, digest: string, resolveAttachments: () => Promise<EmailAttachment[]>, guard: () => void): Promise<Record<string, unknown>> {
    let row = this.row(owner, input.requestId);
    if (row && row.digest !== digest) throw new Error('requestId 已用于另一封邮件，请勿变更重试参数');
    if (row?.provider_id) return { requestId: input.requestId, emailId: row.provider_id, status: 'accepted' };
    const settings = this.settings();
    if (!settings.enabled || !settings.apiKey) throw new Error('邮件发送未启用，请联系管理员配置');
    if (!row) {
      const attachments = await resolveAttachments();
      guard();
      const identity = await this.identity(owner);
      guard();
      const footer = `<p>${EMAIL_FOOTER}</p>`;
      const html = input.html === undefined ? undefined : /<\/body\s*>/i.test(input.html) ? input.html.replace(/<\/body\s*>/i, `${footer}</body>`) : `${input.html}\n${footer}`;
      const message = { from: `"${identity.name}" <${identity.address}>`, to: input.to, subject: input.subject,
        text: `${input.body}\n\n${EMAIL_FOOTER}`, ...(html === undefined ? {} : { html }), ...(attachments.length ? { attachments } : {}) };
      const payload: Payload = { apiKey: settings.apiKey, key: `pa-email/${randomUUID()}`, message };
      this.store.run('INSERT INTO email_deliveries(owner,request_id,digest,payload,created_at) VALUES(?,?,?,?,?)', owner, input.requestId, digest, this.store.encrypt(JSON.stringify(payload)), this.clock());
      row = this.row(owner, input.requestId)!;
    }
    if (row.status === 'rejected') {
      // All preceding attempts were definitely rejected. Keep the content, but allow repaired credentials.
      const payload: Payload = JSON.parse(this.store.decrypt(row.payload));
      payload.apiKey = settings.apiKey;
      payload.key = `pa-email/${randomUUID()}`;
      this.store.run("UPDATE email_deliveries SET payload=?,created_at=?,status='prepared' WHERE owner=? AND request_id=?", this.store.encrypt(JSON.stringify(payload)), this.clock(), owner, input.requestId);
      row = this.row(owner, input.requestId)!;
    }
    // Provider idempotency expires after 24h. Never turn an uncertain old request into a new send.
    if (row.status === 'uncertain' && this.clock() - row.created_at >= 23 * 3600_000) throw new Error('该邮件发送结果待确认，已超过安全重试期限，请人工核查；不要更换 requestId 重发');
    guard();
    if (!this.settings().enabled) throw new Error('邮件发送已停用，请联系管理员');
    const payload: Payload = JSON.parse(this.store.decrypt(row.payload));
    // A crash or lost response after this write leaves an uncertain attempt, never a known rejection.
    this.store.run("UPDATE email_deliveries SET status='uncertain',created_at=? WHERE owner=? AND request_id=?", row.status === 'prepared' ? this.clock() : row.created_at, owner, input.requestId);
    let data: Record<string, unknown>;
    try { data = await this.request('POST', '/emails', payload.apiKey, payload.message, payload.key); }
    catch (error) {
      if (error instanceof EmailRejected && row.status === 'prepared') {
        this.store.run("UPDATE email_deliveries SET status='rejected' WHERE owner=? AND request_id=?", owner, input.requestId);
        throw new Error(`${error.message}；该邮件明确未发送，修正配置后可使用原 requestId 重试；若修改收件人、正文或附件，请作为新邮件使用新 requestId`);
      }
      // A rejection now says nothing about an earlier uncertain attempt. Preserve its key and deadline.
      throw error;
    }
    if (typeof data.id !== 'string' || !data.id) throw new Error('邮件发送结果待确认，请使用原 requestId 重试');
    // Preserve the accepted fact even if the caller stopped or reset while the request was in flight.
    this.store.run('UPDATE email_deliveries SET provider_id=? WHERE owner=? AND request_id=?', data.id, owner, input.requestId);
    return { requestId: input.requestId, emailId: data.id, status: 'accepted' };
  }
  async delivery(owner: string, requestId: string) {
    const row = this.row(owner, requestId);
    if (!row) throw new Error('找不到该邮件发送记录');
    if (row.status === 'rejected') return { requestId, status: 'rejected', message: '服务商明确未接受该邮件，修正配置后可使用原 requestId 和原参数重试' };
    if (!row.provider_id) return { requestId, status: 'uncertain', message: '尚无服务商接受回执；可在安全期限内使用原 requestId 和原参数重试，不要创建新 ID' };
    // Read-only lookup uses the current key, so administrators can repair query permissions after sending.
    const apiKey = this.settings().apiKey;
    if (!apiKey) throw new Error('请管理员配置具有 Full access 权限的邮件服务密钥以查询结果');
    const data = await this.request('GET', `/emails/${encodeURIComponent(row.provider_id)}`, apiKey);
    return { requestId, emailId: row.provider_id, status: typeof data.last_event === 'string' ? data.last_event : 'accepted' };
  }
  private async request(method: string, path: string, apiKey: string, body?: unknown, key?: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetcher(`https://api.resend.com${path}`, { method, signal: AbortSignal.timeout(20000),
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new Error('邮件服务暂不可达，发送结果可能待确认；请查询记录并使用原 requestId 重试'); }
    if (!response.ok) {
      if (method === 'GET' && response.status === 403) throw new Error('当前密钥无权查询邮件，请管理员配置 Full access 权限的密钥；不要因此重新发送邮件');
      const message = `邮件服务请求未成功（HTTP ${response.status}），请检查配置或稍后使用原 requestId 重试`;
      if ([400, 401, 403, 404, 405, 413, 422, 429].includes(response.status)) throw new EmailRejected(message);
      throw new Error(message);
    }
    try { return await response.json() as Record<string, unknown>; }
    catch { throw new Error('邮件服务回执无法确认，请使用原 requestId 重试'); }
  }
}
