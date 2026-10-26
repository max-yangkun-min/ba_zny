import { describe, expect, it } from 'vitest';
import { Navigation } from './navigation';
import { serverOrigin } from './settings';

describe('Personal Agent navigation', () => {
  it('keeps only PA pages in the desktop window', () => {
    const guard = new Navigation('https://pa.example');
    expect(guard.allows('https://ba.example/api/auth/sdk/authorize?client_origin=https://pa.example')).toBe(false);
    expect(guard.allows('https://oauth.example/login')).toBe(false);
    expect(guard.allows('https://oauth.example/oauth/authorize?' + new URLSearchParams({ client_id: 'blade', redirect_uri: 'https://ba.example/api/auth/oauth/casdoor/callback' }))).toBe(false);
    expect(guard.allows('https://oauth.example/login')).toBe(false);
    expect(guard.allows('https://ba.example/api/auth/sdk/callback')).toBe(false);
    expect(guard.allows('https://pa.example/')).toBe(true);
  });
  it('rejects unrelated origins, credential URLs and executable protocols', () => {
    const guard = new Navigation('https://pa.example');
    for (const value of ['file:///tmp/a', 'javascript:alert(1)', 'https://pa.example.evil/', 'https://user:pass@ba.example/', 'https://evil.example']) expect(guard.allows(value)).toBe(false);
    expect(guard.allows('https://oauth.example/oauth/authorize?' + new URLSearchParams({ client_id: 'blade', redirect_uri: 'https://pa.example/api/auth/oauth/casdoor/callback' }))).toBe(false);
    expect(new Navigation('https://new.example').allows('https://ba.example/')).toBe(false);
  });
  it('accepts service root addresses and rejects paths that PA cannot serve', () => {
    expect(serverOrigin(' https://pa.example/ ')).toBe('https://pa.example');
    expect(serverOrigin('http://localhost:3100')).toBe('http://localhost:3100');
    for (const value of ['https://name:password@pa.example', 'https://pa.example/path', 'https://pa.example/?secret=x', 'file:///tmp/a']) expect(() => serverOrigin(value)).toThrow();
  });
});
