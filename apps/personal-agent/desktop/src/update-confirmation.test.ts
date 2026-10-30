import { expect, it, vi } from 'vitest';
import { UpdateConfirmation } from './update-confirmation';

function fixture(response = 1) {
  let state = { state: 'ready', nextVersion: '0.3.0' };
  let active = true;
  const confirm = vi.fn(async () => ({ response }));
  const install = vi.fn();
  const service = new UpdateConfirmation({ status: () => state, active: () => active, confirm, install });
  return { service, confirm, install, status: (value: typeof state) => { state = value; }, inactive: () => { active = false; } };
}

it.each([1, -1])('does not install when the user postpones or closes the prompt (%s)', async response => {
  const f = fixture(response);
  await f.service.request();
  expect(f.confirm).toHaveBeenCalledWith('0.3.0');
  expect(f.install).not.toHaveBeenCalled();
});

it('installs only after an explicit confirmation and allows a later fresh decision', async () => {
  const f = fixture();
  await f.service.request();
  f.confirm.mockResolvedValueOnce({ response: 0 });
  await f.service.request();
  expect(f.confirm).toHaveBeenCalledTimes(2);
  expect(f.install).toHaveBeenCalledTimes(1);
});

it('coalesces download notifications and settings requests into one confirmation', async () => {
  const f = fixture(); let resolve!: (value: { response: number }) => void;
  f.confirm.mockImplementation(() => new Promise(done => { resolve = done; }));
  const automatic = f.service.request(); const settings = f.service.request();
  expect(automatic).toBe(settings);
  expect(f.confirm).toHaveBeenCalledTimes(1);
  resolve({ response: 0 }); await automatic;
  expect(f.install).toHaveBeenCalledTimes(1);
});

it.each(['quit', 'version', 'state'])('discards confirmation after a %s change', async change => {
  const f = fixture();
  f.confirm.mockImplementation(async () => {
    if (change === 'quit') f.inactive();
    else f.status({ state: change === 'state' ? 'error' : 'ready', nextVersion: '0.4.0' });
    return { response: 0 };
  });
  await f.service.request();
  expect(f.install).not.toHaveBeenCalled();
});

it('does not offer installation before a verified download is ready', async () => {
  const f = fixture(0); f.status({ state: 'downloading', nextVersion: '0.3.0' });
  await f.service.request();
  expect(f.confirm).not.toHaveBeenCalled(); expect(f.install).not.toHaveBeenCalled();
});
