/**
 * Lightweight, safe pseudo-HTML template parser for PA message cards.
 *
 * Supports:
 * - Containers: <row gap="sm|md|lg" align="start|center|end|between" cols="1|2|3">, <col ...>, <box title="..." tone="..." gap="...">, <divider />
 * - Display: <title level="1|2|3">...</title>, <text tone="..." emphasis="strong">...</text>, <badge tone="...">...</badge>,
 *            <metric label="..." value="{{v}}" unit="..." note="..." tone="..." />,
 *            <progress label="..." value="{{v}}" total="{{t}}" tone="..." />,
 *            <kv label="..." value="{{v}}" tone="..." />
 * - Form: <input key="..." label="..." placeholder="..." required="true" />, <textarea ... />,
 *         <select key="..." label="..." options="A,B,C" required="true" />, <checkbox key="..." label="..." />, <date key="..." label="..." />
 * - Built-in layout reuse: <layout name="decision|steps|table|metrics|timeline|brief|collect" />
 * - Interpolation: {{path.to.value}}
 */

export interface TemplateNode {
  tag: string;
  attrs: Record<string, string>;
  text: string;
  children: TemplateNode[];
}

const ALLOWED_TAGS = new Set([
  'row', 'col', 'column', 'box', 'divider',
  'title', 'text', 'badge', 'metric', 'progress', 'kv',
  'input', 'textarea', 'select', 'checkbox', 'date',
  'layout',
]);

const VOID_TAGS = new Set(['divider', 'metric', 'progress', 'kv', 'input', 'textarea', 'select', 'checkbox', 'date', 'layout']);

function readPath(data: unknown, path: string): unknown {
  if (!data || typeof data !== 'object') return undefined;
  let current: unknown = data;
  for (const part of path.trim().split('.')) {
    if (current == null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function interpolateTemplate(input: string, data: unknown): string {
  return input.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, path: string) => {
    const value = readPath(data, path);
    if (value === undefined || value === null) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_][a-zA-Z0-9_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    const key = match[1].toLowerCase();
    attrs[key] = match[2] ?? match[3] ?? match[4] ?? 'true';
  }
  return attrs;
}

export function parseCardTemplate(template: string): TemplateNode[] {
  const source = template.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (!source) return [];
  const root: TemplateNode = { tag: 'root', attrs: {}, text: '', children: [] };
  const stack: TemplateNode[] = [root];
  const tokenRe = /<(\/)?([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/)?>|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(source)) !== null) {
    if (match[5] !== undefined) {
      const text = match[5].replace(/\s+/g, ' ');
      if (text.trim()) {
        const parent = stack[stack.length - 1];
        parent.text = parent.text ? `${parent.text}${text}` : text.trim();
      }
      continue;
    }
    const isClose = !!match[1];
    const tag = match[2].toLowerCase();
    const rawAttrs = match[3] ?? '';
    const isSelfClosing = !!match[4] || VOID_TAGS.has(tag);

    if (!ALLOWED_TAGS.has(tag)) {
      throw new Error(`模板包含不支持的标签 <${tag}>`);
    }
    if (isClose) {
      if (stack.length <= 1 || stack[stack.length - 1].tag !== tag) {
        throw new Error(`模板标签未正确闭合：</${tag}>`);
      }
      stack.pop();
      continue;
    }
    const node: TemplateNode = { tag, attrs: parseAttrs(rawAttrs), text: '', children: [] };
    stack[stack.length - 1].children.push(node);
    if (!isSelfClosing) stack.push(node);
  }
  if (stack.length !== 1) {
    throw new Error(`模板标签未闭合：<${stack[stack.length - 1].tag}>`);
  }
  return root.children;
}

export function extractTemplateFormFields(template: string): { key: string; label: string; required?: boolean }[] {
  const nodes = parseCardTemplate(template);
  const fields: { key: string; label: string; required?: boolean }[] = [];
  const walk = (list: TemplateNode[]) => {
    for (const node of list) {
      if (['input', 'textarea', 'select', 'checkbox', 'date'].includes(node.tag) && node.attrs.key && node.attrs.label) {
        fields.push({ key: node.attrs.key, label: node.attrs.label, required: node.attrs.required === 'true' });
      }
      if (node.children.length) walk(node.children);
    }
  };
  walk(nodes);
  return fields;
}
