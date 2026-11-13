// Model-readable PA state only; structured API and stored values stay intact.
export function contextText(value: unknown, indent = ''): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return String(value);
  const entries = Array.isArray(value) ? value.map(item => ['', item] as const) : Object.entries(value);
  if (!entries.length) return Array.isArray(value) ? '[]' : '{}';
  return entries.map(([key, item]) => {
    const prefix = `${indent}- ${key ? `${key}:` : ''}`;
    return item !== null && typeof item === 'object'
      ? `${prefix}\n${contextText(item, `${indent}  `)}`
      : `${prefix}${key ? ' ' : ''}${String(item).replaceAll('\n', `\n${indent}  `)}`;
  }).join('\n');
}
