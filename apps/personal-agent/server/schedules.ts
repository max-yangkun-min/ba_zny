import { recoverGoals } from './goal-recovery.js';
import { AttentionSettings } from './attention-settings.js';
import type { Goals } from './goals.js';
import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import { Store, id } from './store.js';
import type { SandboxScriptResult } from '@blade-hq/agent-client';
import type { DelegationPort } from './delegation.js';

const WEEK = 7 * 86400000;
const scheduleFields = z.object({
  title: z.string().trim().min(1).max(200), description: z.string().max(4000),
  script: z.string().max(200000).describe('可选 Bash 检查脚本。不填则到点直接启动助手。成功时仅 stdout 单独一行输出 SKIPP_THIS_RUN 才跳过（例如无变化时 echo SKIPP_THIS_RUN; exit 0）；仅退出 0 不表示跳过。其余结果交给助手按 instruction 判断是否执行及交付。'), instruction: z.string().min(1).max(64000).describe('执行助手要完成的业务工作与交付要求。只执行一次时，要求交付后调用 schedule_stop。'),
  workdir: z.string().startsWith('/').max(2048).describe('检查脚本在用户沙盒内运行的绝对目录，默认 /root。'), cron: z.string().max(100), dueAt: z.iso.datetime().nullable(), recipientConversationId: z.uuid().optional(), workRefs: z.object({ goalId: z.uuid().optional(), fallback: z.boolean().optional(), taskId: z.uuid().optional(), actionId: z.uuid().optional(), activityId: z.uuid().optional() }), timezone: z.string(),
});
export const scheduleInput = scheduleFields.extend({
  cron: scheduleFields.shape.cron.default(''), dueAt: scheduleFields.shape.dueAt.default(null), workRefs: scheduleFields.shape.workRefs.default({}),
  description: scheduleFields.shape.description.default(''),
  script: scheduleFields.shape.script.default(''),
  workdir: scheduleFields.shape.workdir.default('/root'),
  timezone: scheduleFields.shape.timezone.default('Asia/Shanghai'),
});
export const scheduleUpdateInput = scheduleFields.partial();
export type ScheduleInput = z.input<typeof scheduleInput>;
type ParsedScheduleInput = z.output<typeof scheduleInput>;
interface Schedule extends ParsedScheduleInput { revision: number; id: string; owner: string; enabled: number; deleted: number; expires_at: string; next_at: string | null; created_at: string; updated_at: string }
export class ScheduleError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'BAD_REQUEST', message: string) { super(message); }
}
export function requireWaitRecipient(store: Store, owner: string, scheduleId: string, recipientId: string) {
  const wait = store.get<{recipientConversationId:string;task_id:string|null}>('SELECT s.recipientConversationId,t.id AS task_id FROM schedules s LEFT JOIN conversations c ON c.id=s.recipientConversationId LEFT JOIN tasks t ON t.id=c.task_id WHERE s.owner=? AND s.id=?', owner, scheduleId);
  if (!wait) throw new ScheduleError('NOT_FOUND', '关联等待不存在');
  if (wait.recipientConversationId !== recipientId && (!wait.task_id || store.taskRecipient(owner, wait.task_id) !== recipientId)) throw new ScheduleError('BAD_REQUEST', '等待与事件接收者不对应');
}
interface Run { id: string; owner: string; schedule_id: string; scheduled_at: string; script: string; output: string; exit_code: number | null; timed_out: number; error: string | null; task_id: string | null; status: string; command_id: string | null }

function iterator(cron: string, timezone: string, from: Date, expires: string) {
  if (cron.trim().split(/\s+/).length !== 5 || /H/.test(cron)) throw new ScheduleError('BAD_REQUEST', '请使用五段时间规则');
  new Intl.DateTimeFormat('en', { timeZone: timezone }).format(from);
  return CronExpressionParser.parse(cron, { currentDate: from, endDate: new Date(expires), tz: timezone });
}
function nextTime(cron: string, timezone: string, from: Date, expires: string): string | null {
  const dates = iterator(cron, timezone, from, expires);
  if (!dates.hasNext()) return null;
  const next = dates.next().toDate().toISOString();
  return next < expires ? next : null;
}
function validateTimes(input: Pick<ParsedScheduleInput, 'cron' | 'timezone' | 'dueAt'>, now: Date, expires: string) {
  if (input.dueAt) {
    if (input.cron.trim()) throw new ScheduleError('BAD_REQUEST', '一次时间与周期规则请选择一种');
    if (input.dueAt <= now.toISOString()) throw new ScheduleError('BAD_REQUEST', '请选择未来的继续时间');
    return input.dueAt;
  }
  const dates = iterator(input.cron, input.timezone, now, expires);
  let first: string | null = null; let previous: number | undefined;
  while (dates.hasNext()) {
    const value = dates.next().toDate();
    if (value.toISOString() >= expires) break;
    first ??= value.toISOString();
    if (previous !== undefined && value.getTime() - previous < 600000) throw new ScheduleError('BAD_REQUEST', '执行间隔至少10 分钟');
    previous = value.getTime();
  }
  if (!first) throw new ScheduleError('BAD_REQUEST', '七天有效期内没有执行时间，请调整安排');
  return first;
}

export function dueSchedules(store: Store, at: Date) {
  const stamp = at.toISOString();
  return store.all<{id:string;owner:string;recipientConversationId:string;next_at:string}>(`SELECT s.id,s.owner,s.recipientConversationId,s.next_at FROM schedules s
    LEFT JOIN conversations c ON c.id=s.recipientConversationId AND c.owner=s.owner
    LEFT JOIN tasks t ON t.id=c.task_id AND t.owner=s.owner
    LEFT JOIN goals g ON g.owner=s.owner AND (g.id=json_extract(s.workRefs,'$.goalId') OR g.id=t.goal_id)
    WHERE s.enabled=1 AND s.deleted=0 AND s.next_at<=? AND (s.dueAt IS NOT NULL OR s.expires_at>?) AND (g.id IS NULL OR g.status='active') LIMIT 50`, stamp, stamp);
}
export class Schedules {
  private closed = false;
  private runningIds = new Set<string>();
  private active = new Set<Promise<void>>();
  constructor(private store: Store, private execute: (owner: string, script: string, cwd: string) => Promise<SandboxScriptResult>, private delegation: DelegationPort, private goals: Goals) {}
  get(owner: string, scheduleId: string): Schedule {
    const row = this.store.get<Schedule & { workRefs: string }>('SELECT * FROM schedules WHERE owner=? AND id=?', owner, scheduleId);
    const schedule = row ? { ...row, recipientConversationId: row.recipientConversationId ?? undefined, workRefs: JSON.parse(row.workRefs) as Schedule['workRefs'] } : undefined;
    if (!schedule) throw new ScheduleError('NOT_FOUND', '定时任务不存在');
    return schedule;
  }
  list(owner: string) {
    return this.store.all<Omit<Schedule, 'script' | 'instruction' | 'owner' | 'workRefs'>>('SELECT id,title,description,workdir,cron,timezone,dueAt,revision,recipientConversationId,enabled,deleted,expires_at,next_at,created_at,updated_at FROM schedules WHERE owner=? ORDER BY created_at DESC', owner);
  }
  create(owner: string, value: ScheduleInput, now = new Date()): Schedule {
    if (!this.store.inTransaction) return this.store.transaction(() => this.create(owner, value, now));
    const input = scheduleInput.parse(value); if (input.dueAt) input.dueAt = new Date(input.dueAt).toISOString(); const scheduleId = id(); const stamp = now.toISOString();
    const expires = new Date((input.dueAt ? Date.parse(input.dueAt) : now.getTime()) + WEEK).toISOString(); const next = !input.dueAt && !input.cron ? null : validateTimes(input, now, expires);
    const recipient = input.recipientConversationId ?? this.store.main(owner).id;
    this.validateRecipient(owner, recipient, input.workRefs);
    this.store.run('INSERT INTO schedules(id,owner,title,description,script,instruction,workdir,cron,timezone,expires_at,next_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', scheduleId, owner, input.title, input.description, input.script, input.instruction, input.workdir, input.cron, input.timezone, expires, next, stamp, stamp);
    this.store.run('UPDATE schedules SET recipientConversationId=?,workRefs=?,dueAt=? WHERE id=?', recipient, JSON.stringify(input.workRefs), input.dueAt, scheduleId);
    this.store.mods.saveScheduleSource(owner, scheduleId);
    this.store.event(owner); return this.get(owner, scheduleId);
  }
  update(owner: string, scheduleId: string, patch: Partial<ScheduleInput> & { revision?: number; action?: 'stop' | 'start' | 'renew' | 'delete' }, now = new Date()): Schedule {
    if (!this.store.inTransaction) return this.store.transaction(() => this.update(owner, scheduleId, patch, now));
    const old = this.get(owner, scheduleId); if (patch.revision !== undefined && patch.revision !== old.revision) throw new ScheduleError('BAD_REQUEST', '安排已变化，请重新读取'); if (old.deleted) throw new ScheduleError('BAD_REQUEST', '定时任务已删除');
    const input = scheduleInput.parse({ ...old, ...patch });
    if (input.dueAt) input.dueAt = new Date(input.dueAt).toISOString();
    const eventWait = !input.dueAt && !input.cron;
    const expires = patch.action === 'renew' ? new Date(now.getTime() + WEEK).toISOString() : old.expires_at;
    const enabled = patch.action === 'stop' || patch.action === 'delete' ? 0 : patch.action === 'start' || patch.action === 'renew' ? 1 : old.enabled;
    if (patch.action === 'start' && !input.dueAt && !eventWait && expires <= now.toISOString()) throw new ScheduleError('BAD_REQUEST', '定时任务已到期，明确续开后可继续');
    const changed = input.dueAt !== old.dueAt || input.cron !== old.cron || input.timezone !== old.timezone || patch.action === 'renew';
    const restarting = enabled && !old.enabled;
    let candidate = old.next_at;
    if (eventWait) candidate = null;
    else if (changed || restarting && !input.dueAt) candidate = validateTimes(input,now,expires > now.toISOString() ? expires : new Date(now.getTime()+WEEK).toISOString());
    else if (restarting && input.dueAt) {
      // Resume the saved occurrence, including overdue waits, without replaying consumed ones.
      candidate = this.store.get('SELECT id FROM schedule_runs WHERE schedule_id=? AND scheduled_at=?', scheduleId, input.dueAt) ? null : input.dueAt;
    }
    const next = enabled && (input.dueAt || expires > now.toISOString()) ? candidate : null;
    const recipient = input.recipientConversationId ?? this.store.main(owner).id;
    this.validateRecipient(owner, recipient, input.workRefs);
    this.store.run('UPDATE schedules SET title=?,description=?,script=?,instruction=?,workdir=?,cron=?,timezone=?,enabled=?,deleted=?,expires_at=?,next_at=?,updated_at=? WHERE owner=? AND id=?', input.title,input.description,input.script,input.instruction,input.workdir,input.cron,input.timezone,enabled,patch.action === 'delete' ? 1 : 0,expires,next,now.toISOString(),owner,scheduleId);
    this.store.run('UPDATE schedules SET recipientConversationId=?,workRefs=?,dueAt=?,revision=revision+1 WHERE owner=? AND id=?', recipient, JSON.stringify(input.workRefs), input.dueAt, owner, scheduleId);
    this.store.event(owner); return this.get(owner,scheduleId);
  }
  private validateRecipient(owner: string, recipientId: string, workRefs: Schedule['workRefs']) {
    const recipient = this.store.conversation(recipientId);
    if (!recipient || recipient.owner !== owner || !['main','worker'].includes(recipient.role)) throw new ScheduleError('BAD_REQUEST', '继续工作的接收者不存在');
    if (workRefs.goalId) this.goals.get(owner, workRefs.goalId);
    if (workRefs.taskId && !this.store.task(owner, workRefs.taskId)) throw new ScheduleError('BAD_REQUEST', '关联工作不存在');
    if (workRefs.actionId && !this.store.get('SELECT id FROM goal_actions WHERE owner=? AND id=?', owner, workRefs.actionId)) throw new ScheduleError('BAD_REQUEST', '关联行动不存在');
    if (workRefs.activityId && !this.store.get('SELECT id FROM activity_threads WHERE owner=? AND id=?', owner, workRefs.activityId)) throw new ScheduleError('BAD_REQUEST', '关联活动不存在');
  }
  satisfy(owner: string, scheduleId: string, recipientId: string) {
    requireWaitRecipient(this.store, owner, scheduleId, recipientId);
    this.store.run('UPDATE schedules SET enabled=0,next_at=NULL,revision=revision+1 WHERE owner=? AND id=?', owner, scheduleId);
  }
  forTask(owner: string, taskId: string) {
    return this.store.get<Run>(`SELECT r.* FROM schedule_runs r WHERE r.owner=? AND (r.task_id=? OR r.command_id IN
      (SELECT origin.command_id FROM activity_runs origin JOIN activity_runs worker ON worker.activity_id=origin.activity_id WHERE worker.owner=? AND worker.task_id=?)) ORDER BY r.scheduled_at DESC LIMIT 1`, owner, taskId, owner, taskId);
  }
  runs(owner: string, scheduleId: string, offset = 0) {
    this.get(owner,scheduleId);
    return this.store.all<Omit<Run,'script'|'output'>>('SELECT r.id,r.owner,r.schedule_id,r.scheduled_at,r.exit_code,r.timed_out,r.error,r.task_id,r.command_id,COALESCE(t.status,a.status,r.status) status FROM schedule_runs r LEFT JOIN tasks t ON t.id=r.task_id LEFT JOIN activity_runs a ON a.command_id=r.command_id WHERE r.owner=? AND r.schedule_id=? ORDER BY r.scheduled_at DESC,r.id DESC LIMIT 10 OFFSET ?',owner,scheduleId,offset);
  }
  run(owner: string, runId: string) {
    const run = this.store.get<Run>('SELECT r.*,COALESCE(t.status,a.status,r.status) status FROM schedule_runs r LEFT JOIN tasks t ON t.id=r.task_id LEFT JOIN activity_runs a ON a.command_id=r.command_id WHERE r.owner=? AND r.id=?',owner,runId);
    if (!run) throw new ScheduleError('NOT_FOUND', '执行记录不存在'); return run;
  }
  private nextGoalRecovery = 0;
  async tick(now = new Date()) {
    if (this.closed) return;
    if (now.getTime() >= this.nextGoalRecovery) {
      recoverGoals(this.store, this.goals);
      this.nextGoalRecovery = now.getTime() + 60_000;
    }
    const due = dueSchedules(this.store, now).map(row => this.get(row.owner,row.id));
    for (const schedule of due) {
      if (schedule.workRefs.goalId && !this.store.conversation(schedule.recipientConversationId ?? this.store.main(schedule.owner).id)?.task_id) {
        const goal = this.goals.get(schedule.owner, schedule.workRefs.goalId);
        const reason = !new AttentionSettings(this.store).allowed(schedule.owner, now.getTime()) ? 'quiet_hours'
          : this.store.get("SELECT id FROM tasks WHERE owner=? AND goal_id=? AND status IN ('queued','running','waiting','stopping') AND NOT EXISTS (SELECT 1 FROM tasks finished WHERE finished.owner=? AND finished.goal_id=? AND finished.status IN ('succeeded','failed','stopped') AND finished.updated_at>?) LIMIT 1", schedule.owner, goal.id, schedule.owner, goal.id, goal.continuation?.checkedAt ?? '') ? 'work_in_flight'
          : schedule.workRefs.fallback && goal.continuation?.waitingFor ? 'waiting' : null;
        if (reason) {
          const retryAt = new Date(now.getTime() + new AttentionSettings(this.store).interval() * 60_000).toISOString();
          this.store.transaction(() => {
            this.store.run('UPDATE schedules SET next_at=? WHERE id=? AND next_at=?', retryAt, schedule.id, schedule.next_at);
            this.store.debug(schedule.owner, schedule.recipientConversationId ?? this.store.main(schedule.owner).id, 'goal_check_skipped', { goalId: goal.id, scheduleId: schedule.id, reason, scheduledAt: schedule.next_at });
          });
          continue;
        }
      }
      const runId = this.store.transaction(() => {
        const next = schedule.dueAt ? null : nextTime(schedule.cron,schedule.timezone,now,schedule.expires_at);
        if (!this.store.run('UPDATE schedules SET next_at=? WHERE id=? AND enabled=1 AND deleted=0 AND next_at=?', next,schedule.id,schedule.next_at).changes) return null;
        const runId = id(); this.store.run('INSERT INTO schedule_runs(id,owner,schedule_id,scheduled_at,script,snapshot) VALUES(?,?,?,?,?,?)',runId,schedule.owner,schedule.id,schedule.next_at,schedule.script,JSON.stringify(schedule)); return runId;
      });
      if (runId) this.startCheck(schedule,runId);
    }
  }
  private startCheck(schedule: Schedule, runId: string, recovered?: SandboxScriptResult) {
    this.runningIds.add(runId);
    const job=this.runCheck(schedule,runId,recovered).finally(()=>this.runningIds.delete(runId));
    this.active.add(job);void job.finally(()=>this.active.delete(job));
  }
  recoverChecks() {
    for(const run of this.store.all<{id:string;owner:string;schedule_id:string;snapshot:string}>("SELECT id,owner,schedule_id,snapshot FROM schedule_runs WHERE status='checking' LIMIT 50")) {
      if(this.runningIds.has(run.id))continue;
      const saved=JSON.parse(run.snapshot) as Partial<Schedule>;
      if(!saved.id) {
        this.store.transaction(()=>{
          const commandId=this.store.command(run.owner,this.store.main(run.owner).id,'instruction',{content:'原定时检查期间服务中断，缺少继续快照。请读取原安排和已有结果，决定下一步。',contextAttachments:[{id:`schedule:${run.id}`,label:'待核对的原检查',content:JSON.stringify({scheduleId:run.schedule_id,runId:run.id})}]});
          this.store.run("UPDATE schedule_runs SET status='dispatched',command_id=?,error='原检查缺少继续快照，请核对原安排' WHERE id=?",commandId,run.id);
        });
        continue;
      }
      this.startCheck(saved as Schedule,run.id,{output:'检查期间服务重启，原检查结果未知。请核对已有结果后继续，原脚本未重复执行。',stdout:'',stdout_truncated:false,exit_code:null,timed_out:false,error:'检查结果待核对'});
    }
  }
  private async runCheck(schedule: Schedule, runId: string, recovered?: SandboxScriptResult) {
    try {
      let result: SandboxScriptResult;
      try { result = recovered ?? (schedule.script.trim() ? await this.execute(schedule.owner,schedule.script,schedule.workdir) : { output:'',stdout:'',stdout_truncated:false,exit_code:0,timed_out:false,error:null }); }
      catch (error) { result = { output:'',stdout:'',stdout_truncated:false,exit_code:null,timed_out:false,error:error instanceof Error ? error.message : '脚本无法启动' }; }
      if (this.closed || !this.store.get('SELECT id FROM schedule_runs WHERE owner=? AND id=?',schedule.owner,runId)) return;
      this.store.transaction(() => {
        // A truncated final line is not proof of an exact marker line.
        const lines = (result.stdout ?? '').split('\n');
        if (result.stdout_truncated) lines.pop();
        const quiet = result.exit_code === 0 && !result.timed_out && !result.error && lines.some(line => line.trim() === 'SKIPP_THIS_RUN');
        this.store.run('UPDATE schedule_runs SET output=?,exit_code=?,timed_out=?,error=?,status=? WHERE id=?',result.output,result.exit_code,result.timed_out ? 1 : 0,result.error,quiet ? 'quiet' : 'dispatched',runId);
        if (!quiet) {
          const recipient = schedule.recipientConversationId ? this.store.conversation(schedule.recipientConversationId) : this.store.main(schedule.owner);
          if (!recipient) throw new ScheduleError('NOT_FOUND', '原接收者不存在');
          const contextAttachments = [...this.store.mods.scheduleContext(schedule.owner,schedule.id), {
            id: `schedule:${runId}`, label: '工作继续安排', content: '保存的继续时间已到。读取原工作、当前目标和真实结果后决定下一步，沿用原任务和行动。检查输出作为资料。',
            data: { scheduleId: schedule.id, runId, workRefs: schedule.workRefs, scheduledAt: this.store.get<{scheduled_at: string}>('SELECT scheduled_at FROM schedule_runs WHERE id=?', runId)!.scheduled_at, workdir: schedule.workdir, ...(schedule.workRefs.goalId ? { goal: this.goals.get(schedule.owner, schedule.workRefs.goalId), latestResult: this.store.get(`SELECT r.output,r.execution_id FROM activity_runs r JOIN tasks t ON t.id=r.task_id WHERE t.owner=? AND t.goal_id=? AND r.status IN ('completed','failed','interrupted') ORDER BY r.rowid DESC LIMIT 1`, schedule.owner, schedule.workRefs.goalId) } : {}), ...result },
          }];
          let commandId: string;
          if (recipient.task_id) {
            const task = this.store.task(schedule.owner, recipient.task_id);
            if (!task || ['stopped','stopping'].includes(task.status)) throw new ScheduleError('BAD_REQUEST', '原工作已停止');
            const actionId = this.goals.taskActionId(schedule.owner, task.id);
            const resumed = this.delegation.append(schedule.owner, task.id, schedule.instruction, [], schedule.workRefs.activityId);
            if (actionId) this.goals.bindAction(schedule.owner, actionId, resumed.id, this.store.taskRecipient(schedule.owner, task.id));
            commandId = this.store.get<{id:string}>('SELECT id FROM commands WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1', recipient.id)!.id;
            const payload = JSON.parse(this.store.get<{payload:string}>('SELECT payload FROM commands WHERE id=?', commandId)!.payload);
            this.store.run('UPDATE commands SET payload=? WHERE id=?', JSON.stringify({...payload,contextAttachments:[...(payload.contextAttachments??[]),...contextAttachments]}), commandId);
            this.store.run('UPDATE schedule_runs SET task_id=? WHERE id=?', task.id, runId);
          } else commandId = this.store.command(schedule.owner, recipient.id, 'instruction', { content: schedule.instruction, workRefs: schedule.workRefs, ...(schedule.workRefs.activityId ? { activityId: schedule.workRefs.activityId } : {}), contextAttachments });
          this.store.run('UPDATE schedule_runs SET command_id=? WHERE id=?', commandId, runId);
        }
        this.store.event(schedule.owner);
      });
    } catch (error) {
      if (!this.closed) { this.store.run("UPDATE schedule_runs SET status='failed',error=? WHERE id=?",error instanceof Error ? error.message : '启动失败',runId); this.store.event(schedule.owner); }
    }
  }
  async wait() { await Promise.all([...this.active]); }
  close() { this.closed=true; }
}

export function syncGoalFallback(store: Store, owner: string, goalId: string, needed: boolean) {
  store.run("UPDATE schedules SET enabled=0,next_at=NULL WHERE owner=? AND json_extract(workRefs,'$.goalId')=? AND json_extract(workRefs,'$.fallback')=1", owner, goalId);
  if (!needed) return;
  const stamp = new Date().toISOString();
  const dueAt = new Date(Date.now() + new AttentionSettings(store).interval() * 60_000).toISOString();
  const expires = new Date(Date.parse(dueAt) + WEEK).toISOString();
  store.run(`INSERT INTO schedules(id,owner,title,description,script,instruction,workdir,cron,timezone,expires_at,next_at,created_at,updated_at,recipientConversationId,workRefs,dueAt)
    VALUES(?,?,?,'','','核对目标最新结果，决定下一步并保存目标结论。','/root','','Asia/Shanghai',?,?,?,?,?,?,?)`,
    id(), owner, '目标后续检查', expires, dueAt, stamp, stamp, store.main(owner).id, JSON.stringify({ goalId, fallback: true }), dueAt);
}
