/** Replace push URLs inside a tool result before it is written to the trail.
 *
 * A push address is a bearer credential: push_tokens keeps it encrypted, so
 * storing the same URL in the plaintext debug table would let a database copy
 * without the key post events as the user. The model still gets the real
 * result; only the stored copy loses the URL. */
const PUSH_TOOLS = new Set(['list_push_endpoints', 'create_push_endpoint']);
const REDACTED_URL = '[推送地址见设置-推送]';
export function redactPushUrls(name: string, result: unknown): unknown {
  if (!PUSH_TOOLS.has(name.replace(/^mcp_[^_]+__/, '')) || result === undefined || result === null) return result;
  // A tool result carries the same payload twice: structured content, and a JSON
  // string in content[].text. Walking objects alone would leave the string copy
  // — the one the trail actually keeps — untouched, so both are walked.
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object') return JSON.stringify(walk(parsed));
      } catch { /* not JSON: leave it as text */ }
      return value;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, key === 'url' && typeof item === 'string' && item ? REDACTED_URL : walk(item)]));
  };
  return walk(result);
}
