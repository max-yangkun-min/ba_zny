/** Only an actual browser tool invocation makes a conversation discoverable.
 * Tool records are persisted by PA even when its UI is closed. */
export function hasBrowserToolUse(data: unknown): boolean {
  const tools = (data as { tools?: { name?: string; arguments?: unknown }[] } | null)?.tools;
  return Array.isArray(tools) && tools.some(tool => {
    if (/^(?:browser|chrome)[:./]|^mcp__browser__/.test(tool.name ?? '')) return true;
    if (!/(?:Bash|exec_command|shell)$/.test(tool.name ?? '')) return false;
    let args: any = tool.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { command: args }; } }
    const command = args?.command ?? args?.cmd ?? args?.code;
    return typeof command === 'string' && /\bchrome\s+(?:new|open|goto|tabs|text|eval|screenshot|click|fill|press|attr|scroll|back|forward|reload)\b/.test(command);
  });
}
