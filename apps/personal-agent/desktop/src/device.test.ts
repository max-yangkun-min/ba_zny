import { expect, it } from 'vitest';
import { currentDevice, deviceOS } from './device';
import { hostname, platform } from 'node:os';

it('reports the system computer name and daemon-compatible OS on Windows', () => {
  expect(deviceOS('win32')).toBe('windows');
  expect(deviceOS('darwin')).toBe('darwin');
  expect(deviceOS('linux')).toBe('linux');
  expect(currentDevice()).toMatchObject({ hostname: hostname(), os: deviceOS(platform()) });
});
