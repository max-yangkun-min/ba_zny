import { hostname, arch, platform } from 'node:os';

// Node calls Windows "win32"; the daemon and BA directory call it "windows".
export function deviceOS(value: string): string { return value === 'win32' ? 'windows' : value; }
export function currentDevice() { return { hostname: hostname(), os: deviceOS(platform()), arch: arch() }; }
