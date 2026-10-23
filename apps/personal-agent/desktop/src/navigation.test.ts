import { describe, expect, it } from 'vitest';
import { Navigation } from './navigation';
import { serverOrigin } from './settings';

describe('Personal Agent navigation', () => {
  it('keeps PA → BA SDK authorization → OAuth → BA in the same login session', () => {
    const guard = new Navigation('https://pa.example', 'https://ba.example');
    expect(guard.allows('https://ba.example/api/auth/sdk/authorize?client_origin=https://pa.example')).toBe(true);
    expect(guard.allows('https://oauth.example/login')).toBe(false);
    expect(guard.allows('https://oauth.example/oauth/authorize?' + new URLSearchParams({ client_id: 'blade', redirect_uri: 'https://ba.example/api/auth/oauth/casdoor/callback' }))).toBe(true);
    expect(guard.allows('https://oauth.example/login')).toBe(true);
    expect(guard.allows('https://ba.example/api/auth/sdk/callback')).toBe(true);
    expect(guard.allows('https://pa.example/')).toBe(true);
  });
  it('rejects unrelated origins, credential URLs and executable protocols', () => {
    const guard = new Navigation('https://pa.example', 'https://ba.example');
    for (const value of ['file:///tmp/a', 'javascript:alert(1)', 'https://pa.example.evil/', 'https://user:pass@ba.example/', 'https://evil.example']) expect(guard.allows(value)).toBe(false);
    expect(guard.allows('https://oauth.example/oauth/authorize?' + new URLSearchParams({ client_id: 'blade', redirect_uri: 'https://pa.example/api/auth/oauth/casdoor/callback' }))).toBe(false);
    expect(new Navigation('https://new.example', 'https://new-ba.example').allows('https://ba.example/')).toBe(false);
  });
  it('accepts service root addresses and rejects paths that PA cannot serve', () => {
    expect(serverOrigin(' https://pa.example/ ')).toBe('https://pa.example');
    expect(serverOrigin('http://localhost:3100')).toBe('http://localhost:3100');
    for (const value of ['https://name:password@pa.example', 'https://pa.example/path', 'https://pa.example/?secret=x', 'file:///tmp/a']) expect(() => serverOrigin(value)).toThrow();
  });
});
