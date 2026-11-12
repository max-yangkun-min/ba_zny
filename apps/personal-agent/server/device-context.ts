import type { AccountComputer, BladeClient, ContextAttachment } from '@blade-hq/agent-client';
import { DEVICE_CONTEXT_ID, type DesktopDevice, type OperationTarget, type MessageOperationTarget } from '../shared/device.js';
import { TRPCError } from '@trpc/server';

type ComputerClient = Pick<BladeClient, 'computers'>;
const computerCache = new WeakMap<ComputerClient, { computers?: AccountComputer[]; updated: number; pending?: Promise<AccountComputer[]> }>();

/** Explicit selections always check the account; implicit device hints may use a recent snapshot. */
export async function listAccountComputers(client: ComputerClient, implicit = false): Promise<AccountComputer[]> {
  let cache = computerCache.get(client);
  if (!cache) { cache = { updated: 0 }; computerCache.set(client, cache); }
  const entry = cache;
  const age = Date.now() - entry.updated;
  if (implicit && entry.computers && age < 15_000) return entry.computers;
  const refresh = () => client.computers.listAccount().then(result => {
    entry.computers = result.computers; entry.updated = Date.now(); return result.computers;
  });
  if (!implicit) return refresh();
  if (!entry.pending) {
    const pending = refresh().finally(() => { if (entry.pending === pending) entry.pending = undefined; });
    entry.pending = pending;
  }
  // Observe failures even when returning the stale snapshot immediately.
  const pending = entry.pending.catch(() => [] as AccountComputer[]);
  if (entry.computers && age < 120_000) return entry.computers;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<AccountComputer[]>(resolve => { timer = setTimeout(() => resolve([]), 250); })]); }
  finally { clearTimeout(timer); }
}

/** Resolve only within the sender's account. Never select the first online PC. */
export async function deviceContext(client: Pick<BladeClient, 'computers'>, device?: DesktopDevice, selection?: OperationTarget): Promise<ContextAttachment> {
  if (selection) {
    let computer: AccountComputer | undefined;
    if (selection.kind !== 'sandbox') {
      let computers: AccountComputer[];
      try { computers = await listAccountComputers(client); }
      catch { throw new TRPCError({ code: 'BAD_GATEWAY', message: '暂时无法核实所选电脑，请检查连接后重试。操作位置没有自动切换。' }); }
      if (selection.kind === 'computer') {
        computer = computers.find(c => c.id === selection.computerId);
        if (!computer) throw new TRPCError({ code: 'NOT_FOUND', message: '所选电脑已不在当前账号中，请重新选择操作位置。' });
      } else if (device) {
        const matches = computers.filter(c => c.hostname === device.hostname && c.os === device.os);
        if (matches.length === 1) computer = matches[0];
      }
    }
    const target: MessageOperationTarget = selection.kind === 'sandbox' ? { kind: 'sandbox', label: '沙盒工作区' }
      : { kind: selection.kind, label: computer?.label || computer?.hostname || device?.hostname || '这台电脑', ...(computer ? { computerId: computer.id, os: computer.os } : {}) };
    return {
      id: DEVICE_CONTEXT_ID, label: '本条消息的来源与操作位置', update_format: 'diff',
      content: JSON.stringify({ source: device ? { client: 'desktop', ...device } : { client: 'web' }, operationTarget: target,
        computer: computer ? { id: computer.id, label: target.label, online: computer.online } : null,
        guidance: selection.kind === 'sandbox' ? '本条消息明确选择沙盒工作区。使用沙盒文件和应用，不访问本机或其他电脑；沙盒不能打开用户 Windows 上的应用。文字与位置冲突时先澄清。'
          : computer ? `本条消息明确选择 ${target.label}（${computer.id}）。只在这台电脑操作，离线时不自动换电脑；与文字要求冲突时先澄清。`
          : '用户选择当前电脑，但无法唯一确认对应连接。说明原因并请用户重连或重新选择，不改用沙盒或其他电脑。' }),
      data: { client: device ? 'desktop' : 'web', ...(device ?? {}), operationTarget: target, computer: computer ? { id: computer.id, label: target.label, online: computer.online } : null },
    };
  }
  if (!device) return { id: DEVICE_CONTEXT_ID, label: '本条消息的设备', update_format: 'diff', content: '本条消息来自网页，未提供来源电脑；不能据此推断“这台电脑”的身份，但可以继续用户已明确指定目标的任务。', data: { client: 'web' } };
  let matches: AccountComputer[];
  try {
    matches = (await listAccountComputers(client, true)).filter(c => c.hostname === device.hostname && c.os === device.os);
  } catch { matches = []; }
  const computer = matches.length === 1 ? matches[0] : undefined;
  const target = computer ? { id: computer.id, label: computer.label || device.hostname, online: computer.online } : null;
  return {
    id: DEVICE_CONTEXT_ID, label: '本条消息的设备', update_format: 'diff',
    content: JSON.stringify({ client: 'desktop', ...device, computer: target,
      guidance: computer ? '来源电脑用于解释“这台电脑”；用户明确指定的任务目标优先，后续追问可延续该目标。' : '来源电脑尚未唯一匹配，不能据此确定电脑 ID；不影响继续用户已明确指定目标的任务。' }),
    data: { client: 'desktop', ...device, computer: target },
  };
}
