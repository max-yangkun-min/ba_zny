import { z } from "zod";

export const hostContents = [
  "chat",
  "messages",
  "input",
  "activity",
  "files",
  "goals",
  "navigation",
  "status",
  "preview",
  "browser",
  "schedules",
] as const;
export type HostContent = (typeof hostContents)[number];
export interface LayoutNode {
  id: string;
  type: "block" | "row" | "column" | "stack";
  title?: string;
  content?: { instance: string } | { host: HostContent };
  children?: LayoutNode[];
  active?: string;
  hidden?: boolean;
  size?: { px: number } | { weight: number };
  min?: number;
  max?: number;
  divider?: { width: number; color: string };
  gap?: number;
  padding?: number | [number, number];
  resizable?: boolean;
  movable?: boolean;
  closable?: boolean;
  chrome?: boolean;
  windowDrag?: boolean;
  header?: {
    visible?: boolean;
    position?: "top" | "bottom";
    reveal?: "always" | "hover";
    height?: number;
  };
  look?: {
    fonts?: { family: string; source: string }[];
    theme?:
      | "light"
      | "dark"
      | "graphite"
      | "paper"
      | "ink"
      | "moss"
      | {
          light: "light" | "dark" | "graphite" | "paper" | "ink" | "moss";
          dark: "light" | "dark" | "graphite" | "paper" | "ink" | "moss";
        };
    focus?: { border?: string; background?: string };
    borderWidth?: number;
    colors?: Record<string, string>;
    background?: string;
    color?: string;
    accent?: string;
    font?: string;
    fontSize?: number;
    border?: string;
    radius?: number;
    shadow?: "sm" | "md" | "lg";
    image?: string;
  };
  floating?: LayoutFloat[];
  windows?: LayoutWindow[];
}
export interface LayoutFloat {
  id: string;
  node: LayoutNode;
  edge: "top" | "right" | "bottom" | "left";
  align: "start" | "center" | "end";
  peek?: number;
  hidden?: boolean;
}
export interface LayoutWindow {
  id: string;
  node: LayoutNode;
  kind: "window" | "dialog" | "popup";
  title?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  open?: boolean;
  keep?: boolean;
  frame?: boolean;
}
const color = z
  .string()
  .max(160)
  .refine(
    (s) => !/[;{}<>]|url\s*\(/i.test(s),
    "颜色不能包含外部资源或样式声明",
  );
export const layoutNode: z.ZodType<LayoutNode> = z.lazy(() =>
  z
    .object({
      id: z.string().min(1).max(100),
      type: z.enum(["block", "row", "column", "stack"]),
      title: z.string().max(100).optional(),
      content: z
        .union([
          z.object({ instance: z.uuid() }).strict(),
          z.object({ host: z.enum(hostContents) }).strict(),
        ])
        .optional(),
      children: z.array(layoutNode).max(64).optional(),
      active: z.string().max(100).optional(),
      hidden: z.boolean().optional(),
      size: z
        .union([
          z.object({ px: z.number().min(0).max(10000) }),
          z.object({ weight: z.number().positive().max(1000) }),
        ])
        .optional(),
      min: z.number().min(0).max(10000).optional(),
      max: z.number().min(0).max(10000).optional(),
      divider: z
        .object({ width: z.number().min(0).max(20), color })
        .strict()
        .optional(),
      gap: z.number().min(0).max(100).optional(),
      padding: z
        .union([
          z.number().min(0).max(100),
          z.tuple([z.number().min(0).max(100), z.number().min(0).max(100)]),
        ])
        .optional(),
      resizable: z.boolean().optional(),
      movable: z.boolean().optional(),
      closable: z.boolean().optional(),
      chrome: z.boolean().optional(),
      windowDrag: z.boolean().optional(),
      header: z
        .object({
          visible: z.boolean().optional(),
          position: z.enum(["top", "bottom"]).optional(),
          reveal: z.enum(["always", "hover"]).optional(),
          height: z.number().min(20).max(120).optional(),
        })
        .strict()
        .optional(),
      look: z
        .object({
          fonts: z
            .array(
              z
                .object({
                  family: z.string().min(1).max(100),
                  source: z
                    .string()
                    .max(500)
                    .regex(/^\/[a-zA-Z0-9_][a-zA-Z0-9_./%-]*$/),
                })
                .strict(),
            )
            .max(8)
            .optional(),
          theme: z
            .union([
              z.enum(["light", "dark", "graphite", "paper", "ink", "moss"]),
              z
                .object({
                  light: z.enum([
                    "light",
                    "dark",
                    "graphite",
                    "paper",
                    "ink",
                    "moss",
                  ]),
                  dark: z.enum([
                    "light",
                    "dark",
                    "graphite",
                    "paper",
                    "ink",
                    "moss",
                  ]),
                })
                .strict(),
            ])
            .optional(),
          focus: z
            .object({ border: color.optional(), background: color.optional() })
            .strict()
            .optional(),
          borderWidth: z.number().min(0).max(20).optional(),
          colors: z
            .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]{0,50}$/), color)
            .optional(),
          background: color.optional(),
          color: color.optional(),
          accent: color.optional(),
          font: z.string().max(100).optional(),
          fontSize: z.number().min(10).max(72).optional(),
          border: color.optional(),
          radius: z.number().min(0).max(100).optional(),
          shadow: z.enum(["sm", "md", "lg"]).optional(),
          image: z
            .string()
            .max(500)
            .regex(/^\/[a-zA-Z0-9_][a-zA-Z0-9_./%-]*$/)
            .optional(),
        })
        .strict()
        .optional(),
      floating: z
        .array(
          z
            .object({
              id: z.string().min(1).max(100),
              node: layoutNode,
              edge: z.enum(["top", "right", "bottom", "left"]),
              align: z.enum(["start", "center", "end"]),
              peek: z.number().min(12).max(200).optional(),
              hidden: z.boolean().optional(),
            })
            .strict(),
        )
        .max(24)
        .optional(),
      windows: z
        .array(
          z
            .object({
              id: z.string().min(1).max(100),
              node: layoutNode,
              kind: z.enum(["window", "dialog", "popup"]),
              title: z.string().max(100).optional(),
              x: z.number().min(0).max(10000).optional(),
              y: z.number().min(0).max(10000).optional(),
              width: z.number().min(160).max(10000).optional(),
              height: z.number().min(100).max(10000).optional(),
              open: z.boolean().optional(),
              keep: z.boolean().optional(),
              frame: z.boolean().optional(),
            })
            .strict(),
        )
        .max(24)
        .optional(),
    })
    .strict(),
);
export function walkLayout(
  node: LayoutNode,
  visit: (node: LayoutNode) => void,
) {
  visit(node);
  for (const n of node.children ?? []) walkLayout(n, visit);
  for (const f of node.floating ?? []) walkLayout(f.node, visit);
  for (const w of node.windows ?? []) walkLayout(w.node, visit);
}
export function checkLayout(root: LayoutNode, instances: readonly string[]) {
  const ids = new Set<string>();
  const mounted = new Set<string>();
  const hosts = new Set<string>();
  let count = 0;
  function check(n: LayoutNode, depth: number) {
    if (depth > 16 || ++count > 160)
      throw Error("布局过大，请减少层级或面板数量");
    if (ids.has(n.id)) throw Error("布局节点标识重复");
    ids.add(n.id);
    if (n.min !== undefined && n.max !== undefined && n.min > n.max)
      throw Error("布局最小尺寸大于最大尺寸");
    if (n.type === "block") {
      if (!n.content || n.children?.length)
        throw Error("面板必须引用一项内容，不能同时包含子节点");
      if ("instance" in n.content) {
        if (
          !instances.includes(n.content.instance) ||
          mounted.has(n.content.instance)
        )
          throw Error("组件引用不存在或重复挂载");
        mounted.add(n.content.instance);
      } else {
        const parts =
          n.content.host === "chat" ? ["messages", "input"] : [n.content.host];
        for (const host of parts) {
          if (hosts.has(host)) throw Error("平台内容不能重复挂载");
          hosts.add(host);
        }
      }
    } else if (
      n.content ||
      (!n.children?.length && !n.floating?.length && !n.windows?.length)
    )
      throw Error("容器必须包含子节点或浮动窗口");
    if (n.active && !n.children?.some((c) => c.id === n.active))
      throw Error("页签引用不存在");
    for (const c of n.children ?? []) check(c, depth + 1);
    for (const item of [...(n.floating ?? []), ...(n.windows ?? [])]) {
      if (ids.has(item.id)) throw Error("浮动区域标识重复");
      ids.add(item.id);
      check(item.node, depth + 1);
    }
  }
  check(root, 0);
}
export function layoutInstanceIds(root: LayoutNode) {
  const ids: string[] = [];
  walkLayout(root, (n) => {
    if (n.content && "instance" in n.content) ids.push(n.content.instance);
  });
  return ids;
}
function visibleLayoutNodes(definition: LayoutNode, zoom?: string): LayoutNode[] {
  let root=definition;
  if (zoom) walkLayout(root,n=>{if(n.id===zoom)root=n;});
  if (root.hidden) return [];
  const visible = root.children?.filter(c=>!c.hidden) ?? [];
  const active = visible.find(c=>c.id===root.active)?.id ?? visible[0]?.id;
  const children = root.type==='stack' ? visible.filter(c=>c.id===active) : visible;
  return [root,...children.flatMap(n=>visibleLayoutNodes(n)),
    ...(root.floating??[]).filter(f=>!f.hidden).flatMap(f=>visibleLayoutNodes(f.node)),
    ...(root.windows??[]).filter(w=>w.open!==false).flatMap(w=>visibleLayoutNodes(w.node))];
}
export function visibleLayoutInstances(root: LayoutNode): string[] {
  return visibleLayoutNodes(root).flatMap(n=>n.content&&'instance' in n.content?[n.content.instance]:[]);
}
export function mapLayout(
  root: LayoutNode,
  change: (n: LayoutNode) => LayoutNode,
): LayoutNode {
  return change({
    ...root,
    children: root.children?.map((n) => mapLayout(n, change)),
    floating: root.floating?.map((f) => ({
      ...f,
      node: mapLayout(f.node, change),
    })),
    windows: root.windows?.map((w) => ({
      ...w,
      node: mapLayout(w.node, change),
    })),
  });
}
export function moveLayout(
  root: LayoutNode,
  source: string,
  target: string,
  edge: "center" | "left" | "right" | "top" | "bottom",
): LayoutNode {
  let allowed = true;
  function permissions(n: LayoutNode, parent = true) {
    const movable = n.movable ?? parent;
    if (n.id === source) allowed = movable;
    for (const c of n.children ?? []) permissions(c, movable);
    for (const f of n.floating ?? []) permissions(f.node, movable);
    for (const w of n.windows ?? []) permissions(w.node, movable);
  }
  permissions(root);
  if (!allowed) return root;
  let from: LayoutNode | undefined;
  let to: LayoutNode | undefined;
  walkLayout(root, (n) => {
    if (n.id === source) from = n;
    if (n.id === target) to = n;
  });
  if (!from || !to || source === target) return root;
  let related = false;
  walkLayout(from, (n) => {
    if (n.id === target) related = true;
  });
  walkLayout(to, (n) => {
    if (n.id === source) related = true;
  });
  if (related) return root;
  if(edge==='center'){
    const swapped=mapLayout(root,n=>n.id===source?to!:n.id===target?from!:n);
    return mapLayout(swapped,n=>({...n,active:n.active===source?target:n.active===target?source:n.active}));
  }
  const removed = mapLayout(root, (n) => ({
    ...n,
    children: n.children?.filter((c) => c.id !== source),
    floating: n.floating?.filter((f) => f.node.id !== source),
    windows: n.windows?.filter((w) => w.node.id !== source),
  }));
  const existing = new Set<string>();
  walkLayout(root, (n) => {
    existing.add(n.id);
    for (const f of n.floating ?? []) existing.add(f.id);
    for (const w of n.windows ?? []) existing.add(w.id);
  });
  let serial = 1;
  while (existing.has(`split-${serial}`)) serial++;
  const inserted = mapLayout(removed, (n) =>
    n.id === target
      ? {
          id: `split-${serial}`,
          type: edge === "left" || edge === "right" ? "row" : "column",
          children: edge === "left" || edge === "top" ? [from!, n] : [n, from!],
        }
      : n,
  );
  function populated(n: LayoutNode) {
    return (
      n.type === "block" ||
      !!n.children?.length ||
      !!n.floating?.length ||
      !!n.windows?.length
    );
  }
  function clean(n: LayoutNode): LayoutNode {
    const children = n.children?.map(clean).filter(populated);
    return {
      ...n,
      children,
      active:
        n.active && children?.some((c) => c.id === n.active)
          ? n.active
          : undefined,
      floating: n.floating
        ?.map((f) => ({ ...f, node: clean(f.node) }))
        .filter((f) => populated(f.node)),
      windows: n.windows
        ?.map((w) => ({ ...w, node: clean(w.node) }))
        .filter((w) => populated(w.node)),
    };
  }
  return clean(inserted);
}

export const layoutCommand = z
  .object({
    type: z.enum(["show", "hide", "toggle", "select"]),
    id: z.string().min(1).max(100),
    child: z.string().max(100).optional(),
  })
  .strict();
export type LayoutCommand = z.infer<typeof layoutCommand>;
export function applyLayoutCommand(
  root: LayoutNode,
  command: LayoutCommand,
): LayoutNode {
  let found = false;
  const next = mapLayout(root, (n) => {
    if (n.id === command.id) {
      found = true;
      if (command.type === "select") {
        if (
          n.type !== "stack" ||
          !n.children?.some((c) => c.id === command.child)
        )
          throw Error("目标页签不存在");
        return { ...n, active: command.child };
      }
      return {
        ...n,
        hidden: command.type === "toggle" ? !n.hidden : command.type === "hide",
      };
    }
    return {
      ...n,
      floating: n.floating?.map((f) => {
        if (f.id !== command.id) return f;
        found = true;
        return {
          ...f,
          hidden:
            command.type === "toggle" ? !f.hidden : command.type === "hide",
        };
      }),
      windows: n.windows?.map((w) => {
        if (w.id !== command.id) return w;
        found = true;
        return {
          ...w,
          open:
            command.type === "toggle"
              ? w.open === false
              : command.type !== "hide",
        };
      }),
    };
  });
  if (!found) throw Error("布局目标不存在");
  return next;
}

export function savedLayout(root: LayoutNode): LayoutNode {
  return mapLayout(root, (n) => ({
    ...n,
    windows: n.windows?.map((w) => (w.keep ? w : { ...w, open: false })),
  }));
}

/** Definition edits win on edited fields; unrelated personal arrangements survive. */
export function reconcileLayout(
  before: LayoutNode,
  after: LayoutNode,
  current: LayoutNode,
): LayoutNode {
  const old = new Map<string, LayoutNode>();
  const next = new Map<string, LayoutNode>();
  const live = new Map<string, LayoutNode>();
  walkLayout(before, (n) => old.set(n.id, n));
  walkLayout(after, (n) => next.set(n.id, n));
  walkLayout(current, (n) => live.set(n.id, n));
  const shape = (n: LayoutNode) =>
    JSON.stringify([
      n.type,
      n.content,
      n.children?.map((c) => c.id),
      n.floating?.map((f) => [f.id, f.node.id]),
      n.windows?.map((w) => [w.id, w.node.id]),
    ]);
  const structural =
    old.size !== next.size ||
    [...next].some(
      ([id, n]) => !old.has(id) || shape(old.get(id)!) !== shape(n),
    );
  return mapLayout(structural ? after : current, (n) => {
    const previous = old.get(n.id);
    const definition = next.get(n.id);
    const view = live.get(n.id);
    if (!definition || !previous) return n;
    const merged = {
      ...n,
      ...definition,
      children: n.children,
      floating: n.floating,
      windows: n.windows,
    };
    for(const key of Object.keys(previous))if(!(key in definition)&&!['children','floating','windows'].includes(key))Reflect.deleteProperty(merged,key);
    for (const key of ["size", "hidden", "active"] as const)
      if (
        JSON.stringify(previous[key]) === JSON.stringify(definition[key]) &&
        view
      )
        Object.assign(merged, { [key]: view[key] });
    if (merged.active && !merged.children?.some((c) => c.id === merged.active))
      merged.active = undefined;
    merged.floating = n.floating?.map((item) => {
      const f = definition.floating?.find((value) => value.id === item.id) ?? item;
      const a = previous.floating?.find((v) => v.id === f.id);
      const v = view?.floating?.find((v) => v.id === f.id);
      const node = item.node;
      return {
        ...f,
        node,
        ...(a && v
          ? Object.fromEntries(
              (["edge", "align", "hidden"] as const)
                .filter((k) => a[k] === f[k])
                .map((k) => [k, v[k]]),
            )
          : {}),
      };
    });
    merged.windows = n.windows?.map((item) => {
      const w = definition.windows?.find((value) => value.id === item.id) ?? item;
      const a = previous.windows?.find((v) => v.id === w.id);
      const v = view?.windows?.find((v) => v.id === w.id);
      const node = item.node;
      return {
        ...w,
        node,
        ...(a && v
          ? Object.fromEntries(
              (["x", "y", "width", "height", "open"] as const)
                .filter((k) => a[k] === w[k])
                .map((k) => [k, v[k]]),
            )
          : {}),
      };
    });
    return merged;
  });
}

export function layoutHasHost(root: LayoutNode | undefined, host: HostContent, zoom?: string) {
  return !!root && visibleLayoutNodes(root,zoom).some(n=>n.content&&'host' in n.content&&
    (n.content.host===host||(n.content.host==='chat'&&['messages','input'].includes(host))));
}
