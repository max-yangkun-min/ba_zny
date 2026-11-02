import { ModSwitcher } from './ModSwitcher';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type PointerEvent,
} from "react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@blade-hq/ui/components/dialog";
import {
  type GroupImperativeHandle,
  ResizablePanel,
  ResizablePanelGroup,
  ResizableSeparator,
} from "@blade-hq/ui/composites/resizable";
import { LayoutMount, LayoutAppearance } from "./LayoutSlots";
import {
  mapLayout,
  moveLayout,
  walkLayout,
  type LayoutNode,
  type LayoutWindow,
  type LayoutFloat,
} from "../shared/mod-layout";

type Props = {
  root: LayoutNode;
  onChange: (change: LayoutNode|((current:LayoutNode)=>LayoutNode)) => void;
  host: (name: string) => ReactNode;
  panel: (id: string) => ReactNode;
  editing?: boolean;
  zoom?: string;
  onZoom?: (id?: string) => void;
};
function appearance(n: LayoutNode): CSSProperties {
  const l = n.look;
  const selected =
    typeof l?.theme === "object"
      ? matchMedia("(prefers-color-scheme:dark)").matches
        ? l.theme.dark
        : l.theme.light
      : l?.theme;
  const theme = ["dark", "graphite", "ink", "moss"].includes(selected ?? "")
    ? {
        canvas: "#16202c",
        panel: "#202d3d",
        foreground: "#e1eaf5",
        muted: "#94a8c0",
        header: "#233247",
        input: "#26384d",
        user: "#24466b",
        assistant: "#243247",
        border: "#41556c",
      }
    : ["light", "paper"].includes(selected ?? "")
      ? {
          canvas: "#edf1f6",
          panel: "#fff",
          foreground: "#223044",
          muted: "#70849b",
          header: "#f9fbfd",
          input: "#edf2f8",
          user: "#deebfa",
          assistant: "#f0f4f8",
          border: "#dce3ec",
        }
      : {};
  return {
    ...Object.fromEntries(
      Object.entries({ ...theme, ...l?.colors }).map(([k, v]) => [
        `--layout-${k}`,
        v,
      ]),
    ),
    gap: n.gap,
    padding: Array.isArray(n.padding)
      ? n.padding.map((v) => `${v}px`).join(" ")
      : n.padding,
    background:
      l?.image || l?.background
        ? `var(--layout-focused-background, ${l.image ? `url("${l.image}") center / cover` : l.background})`
        : undefined,
    color: l?.color,
    fontFamily: l?.font,
    fontSize: l?.fontSize,
    border: l?.border
      ? `${l.borderWidth ?? 1}px solid var(--layout-focused-border, ${l.border})`
      : undefined,
    borderRadius: l?.radius,
    boxShadow: l?.shadow
      ? `0 ${l.shadow === "sm" ? 2 : l.shadow === "md" ? 6 : 12}px 24px #0003`
      : undefined,
    "--layout-focus-border": l?.focus?.border,
    "--layout-focus-bg": l?.focus?.background,
    "--layout-foreground":
      l?.color ?? l?.colors?.foreground ?? theme.foreground,
    "--layout-accent": l?.accent ?? l?.colors?.accent,
  } as CSSProperties;
}
export default function ModLayout(props: Props) {
  const [drag, setDrag] = useState("");
  const [narrow, setNarrow] = useState(
    () => matchMedia("(max-width:700px)").matches,
  );
  useEffect(() => {
    const media = matchMedia("(max-width:700px)");
    const change = () => setNarrow(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  const root = props.root;
  const [systemDark, setSystemDark] = useState(
    () => matchMedia("(prefers-color-scheme:dark)").matches,
  );
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme:dark)");
    const changed = () => setSystemDark(media.matches);
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  const appearanceValue = useMemo(
    () => ({ root, systemDark }),
    [root, systemDark],
  );
  const fonts: { family: string; source: string }[] = [];
  walkLayout(root, (n) => fonts.push(...(n.look?.fonts ?? [])));
  const fontKey = JSON.stringify(fonts);
  const [fontError, setFontError] = useState("");
  useEffect(() => {
    let active = true;
    const faces: FontFace[] = [];
    setFontError("");
    for (const font of JSON.parse(fontKey) as typeof fonts) {
      const face = new FontFace(font.family, `url("${font.source}")`);
      faces.push(face);
      void face
        .load()
        .then((loaded) => {
          if (active) document.fonts.add(loaded);
        })
        .catch(() => {
          if (active) setFontError("自定义字体未加载，当前使用系统字体。");
        });
    }
    return () => {
      active = false;
      for (const face of faces) document.fonts.delete(face);
    };
  }, [fontKey]);
  function update(id: string, change: (n: LayoutNode) => LayoutNode) {
    props.onChange(current=>mapLayout(current, (n) => (n.id === id ? change(n) : n)));
  }
  function render(n: LayoutNode, inheritedMovable = true, visible = true): ReactNode {
    const movable = n.movable ?? inheritedMovable;
    if (n.hidden) return null;
    const children = n.children?.filter((c) => !c.hidden) ?? [];
    const selected =
      children.find((c) => c.id === n.active)?.id ?? children[0]?.id;
    const header = n.header?.visible !== false && (n.title || props.editing);
    return (
      <section
        key={n.id}
        data-layout-node={n.id}
        data-node-type={n.type}
        data-window-drag={n.windowDrag}
        className={`layout-node layout-${n.type} ${props.zoom && props.zoom !== n.id ? "layout-zoom-other" : ""}`}
        style={appearance(n)}
      >
        {header && (
          <div
            className={`layout-node-heading ${n.header?.reveal === "hover" ? "reveal-hover" : ""} ${n.header?.position === "bottom" ? "heading-bottom" : ""}`}
            style={{ height: n.header?.height }}
            draggable={props.editing && movable}
            onDragStart={(e) => {
              e.stopPropagation();
              setDrag(n.id);
              e.dataTransfer.setData("text/plain", n.id);
            }}
          >
            <span>{n.title ?? (n.type === "block" ? "面板" : "分组")}</span>
            {!props.zoom && props.onZoom && <button
              type="button"
              aria-label={`放大${n.title ?? n.id}`}
              onClick={() => props.onZoom?.(props.zoom ? undefined : n.id)}
            >
              放大
            </button>}
            {props.editing && n.closable !== false && (
              <button
                type="button"
                aria-label={`隐藏${n.title ?? n.id}`}
                onClick={() => update(n.id, (v) => ({ ...v, hidden: true }))}
              >
                隐藏
              </button>
            )}
          </div>
        )}
        {props.editing && drag && drag !== n.id && (
          <div className="layout-drop-targets">
            {(["left", "top", "center", "bottom", "right"] as const).map(
              (edge) => (
                <div
                  key={edge}
                  data-edge={edge}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    props.onChange(current=>moveLayout(current, drag, n.id, edge));
                    setDrag("");
                  }}
                >
                  {edge === "center"
                    ? "交换"
                    : edge === "left"
                      ? "左侧"
                      : edge === "right"
                        ? "右侧"
                        : edge === "top"
                          ? "上方"
                          : "下方"}
                </div>
              ),
            )}
          </div>
        )}
        {n.type === "block" ? (
          <div className="layout-block-body">
            {n.content &&
              ("instance" in n.content ? (
                <LayoutMount name={`instance:${n.content.instance}`} />
              ) : (
                props.host(n.content.host)
              ))}
          </div>
        ) : n.type === "stack" ? (
          <>
            <div
              hidden={n.header?.visible === false}
              style={{
                order: n.header?.position === "bottom" ? 2 : undefined,
                height: n.header?.height,
              }}
              className="layout-tabs"
              role="tablist"
              aria-label={n.title ?? "面板切换"}
            >
              {children.map((c) => (
                <button
                  type="button"
                  role="tab"
                  key={c.id}
                  aria-selected={selected === c.id}
                  onClick={() => update(n.id, (v) => ({ ...v, active: c.id }))}
                >
                  {c.title ?? c.id}
                </button>
              ))}
            </div>
            <div className="layout-stack-body">
              {children.map((c) => (
                <div
                  key={c.id}
                  hidden={selected !== c.id}
                  className="layout-stack-page"
                >
                  {render(c, movable,visible&&selected===c.id)}
                </div>
              ))}
            </div>
          </>
        ) : children.length ? (
          <LayoutSplit
            key={`${n.id}:${children.map((c) => c.id).join(",")}`}
            node={n}
            narrow={narrow}
            onChange={(sizes) =>
              update(n.id, (v) => ({
                ...v,
                children: v.children?.map((c) =>
                  sizes[c.id] ? { ...c, size: sizes[c.id] } : c,
                ),
              }))
            }
          >
            {children.map((c) => render(c, movable,visible))}
          </LayoutSplit>
        ) : (
          <div className="layout-empty" />
        )}
        {n.floating?.map(
          (f) =>
            !f.hidden && (
              <Floating
                key={f.id}
                item={f}
                onChange={(value) =>
                  update(n.id, (v) => ({
                    ...v,
                    floating: v.floating?.map((old) =>
                      old.id === f.id ? value : old,
                    ),
                  }))
                }
              >
                {render(f.node, movable,visible)}
              </Floating>
            ),
        )}
        {n.windows?.map(
          (w) =>
            visible&&w.open !== false && (
              <Window
                key={w.id}
                theme={appearance({
                  id: "window-theme",
                  type: "block",
                  look: { ...root.look, ...n.look },
                })}
                item={w}
                onChange={(value) =>
                  update(n.id, (v) => ({
                    ...v,
                    windows: v.windows?.map((old) =>
                      old.id === w.id ? value : old,
                    ),
                  }))
                }
              >
                {render(w.node, movable,visible)}
              </Window>
            ),
        )}
      </section>
    );
  }
  let shown = root;
  if (props.zoom)
    walkLayout(root, (n) => {
      if (n.id === props.zoom) shown = n;
    });
  const instances: string[] = [];
  walkLayout(root, (n) => {
    if (n.content && "instance" in n.content)
      instances.push(n.content.instance);
  });
  return (
    <LayoutAppearance.Provider value={appearanceValue}>
      <div
        className={`mod-layout ${props.editing ? "layout-editing" : ""}`}
        style={{ ...appearance(root), padding: undefined, gap: undefined }}
        onDragEnd={() => setDrag("")}
      >
        {props.zoom && props.onZoom && <button type="button" className="layout-zoom-exit" onClick={() => props.onZoom?.(undefined)}>退出放大</button>}
        <div className="layout-tree">{render(shown)}</div>
        {fontError && (
          <output className="layout-font-warning">{fontError}</output>
        )}
        <div hidden className="layout-panel-sources">
          {instances.map((id) => (
            <PanelSource key={id} id={id}>
              {props.panel(id)}
            </PanelSource>
          ))}
        </div>
      </div>
    </LayoutAppearance.Provider>
  );
}
function PanelSource({ id, children }: { id: string; children: ReactNode }) {
  return <PanelContent name={`instance:${id}`}>{children}</PanelContent>;
}
// Component state and execution remain mounted while their presentation moves.
import { LayoutSource as PanelContent } from "./LayoutSlots";
function Floating({
  item,
  children,
  onChange,
}: {
  item: LayoutFloat;
  children: ReactNode;
  onChange: (item: LayoutFloat) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const vertical = item.edge === "left" || item.edge === "right";
  const style: CSSProperties = vertical
    ? {
        [item.edge]: 12,
        top:
          item.align === "start"
            ? 12
            : item.align === "end"
              ? undefined
              : "50%",
        bottom: item.align === "end" ? 12 : undefined,
        transform: item.align === "center" ? "translateY(-50%)" : undefined,
      }
    : {
        [item.edge]: 12,
        left:
          item.align === "start"
            ? 12
            : item.align === "end"
              ? undefined
              : "50%",
        right: item.align === "end" ? 12 : undefined,
        transform: item.align === "center" ? "translateX(-50%)" : undefined,
      };
  return (
    <div
      ref={ref}
      className={`layout-float ${item.peek && !open ? "float-peeking" : ""}`}
      style={{
        ...style,
        width: vertical ? 340 : 500,
        maxWidth: "calc(100% - 24px)",
        height: 280,
        ...(item.peek && !open
          ? { width: item.peek, height: vertical ? 180 : 44 }
          : {}),
      }}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <div
        className="float-grip"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          const start = { x: e.clientX, y: e.clientY };
          const element = e.currentTarget;
          element.setPointerCapture(e.pointerId);
          const move = (event: globalThis.PointerEvent) => {
            if (ref.current) {
              ref.current.style.translate = `${event.clientX - start.x}px ${event.clientY - start.y}px`;
            }
          };
          const end = (event: globalThis.PointerEvent) => {
            element.removeEventListener("pointermove", move);
            element.removeEventListener("pointerup", end);
            const rect = ref.current?.parentElement?.getBoundingClientRect();
            if (!rect) return;
            const x = (event.clientX - rect.left) / rect.width;
            const y = (event.clientY - rect.top) / rect.height;
            const distances = [
              { edge: "left" as const, d: x },
              { edge: "right" as const, d: 1 - x },
              { edge: "top" as const, d: y },
              { edge: "bottom" as const, d: 1 - y },
            ].sort((a, b) => a.d - b.d);
            const edge = distances[0].edge;
            const t = edge === "left" || edge === "right" ? y : x;
            if (ref.current) ref.current.style.translate = "";
            onChange({
              ...item,
              edge,
              align: t < 1 / 3 ? "start" : t > 2 / 3 ? "end" : "center",
            });
          };
          element.addEventListener("pointermove", move);
          element.addEventListener("pointerup", end);
        }}
      >
        <span>{item.node.title ?? "浮动面板"}</span>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? "收起" : "展开"}
        </button>
      </div>
      <div className="float-content">{children}</div>
      <select
        aria-label="浮动停靠位置"
        value={item.edge}
        onChange={(e) =>
          onChange({ ...item, edge: e.target.value as LayoutFloat["edge"] })
        }
      >
        {["left", "right", "top", "bottom"].map((edge, i) => (
          <option key={edge} value={edge}>
            {["左侧", "右侧", "顶部", "底部"][i]}
          </option>
        ))}
      </select>
    </div>
  );
}
function Window({
  item,
  children,
  onChange,
  theme,
}: {
  theme?: CSSProperties;
  item: LayoutWindow;
  children: ReactNode;
  onChange: (item: LayoutWindow) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [front, setFront] = useState(1);
  const close = () => onChange({ ...item, open: false });
  function drag(e: PointerEvent<HTMLElement>) {
    if ((e.target as HTMLElement).closest("button")) return;
    const element = e.currentTarget;
    element.setPointerCapture(e.pointerId);
    const start = { x: e.clientX, y: e.clientY };
    const rect = ref.current?.getBoundingClientRect();
    const original = { x: rect?.left ?? item.x ?? 40, y: rect?.top ?? item.y ?? 60 };
    let x = original.x;
    let y = original.y;
    const move = (event: globalThis.PointerEvent) => {
      x = Math.max(
        0,
        Math.min(window.innerWidth - 160, original.x + event.clientX - start.x),
      );
      y = Math.max(
        0,
        Math.min(window.innerHeight - 80, original.y + event.clientY - start.y),
      );
      if (ref.current) {
        ref.current.style.left = `${x}px`;
        ref.current.style.top = `max(calc(var(--window-titlebar-height,0px) + var(--pa-controls-height,52px)), ${y}px)`;
      }
    };
    const end = () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", end);
      onChange({ ...item, x, y: ref.current?.getBoundingClientRect().top ?? y });
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", end);
  }
  function resize(e: PointerEvent<HTMLElement>) {
    e.preventDefault();
    e.stopPropagation();
    const element = e.currentTarget;
    element.setPointerCapture(e.pointerId);
    const start = {
      x: e.clientX,
      y: e.clientY,
      w: ref.current?.offsetWidth ?? 520,
      h: ref.current?.offsetHeight ?? 400,
    };
    let width = start.w;
    let height = start.h;
    const move = (event: globalThis.PointerEvent) => {
      width = Math.max(
        160,
        Math.min(innerWidth, start.w + event.clientX - start.x),
      );
      height = Math.max(
        100,
        Math.min(innerHeight, start.h + event.clientY - start.y),
      );
      if (ref.current) {
        ref.current.style.width = `${width}px`;
        ref.current.style.height = `${height}px`;
      }
    };
    const end = () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerup", end);
      onChange({ ...item, width, height });
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerup", end);
  }
  if (item.kind === "dialog")
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent
          className="mod-layout layout-dialog"
          style={theme}
          aria-describedby={undefined}
        >
          <header className="layout-dialog-heading"><DialogTitle>{item.title ?? item.node.title ?? "窗口"}</DialogTitle><ModSwitcher inline beforeSelect={close} /></header>
          <div className="layout-window-content">{children}</div>
        </DialogContent>
      </Dialog>
    );
  return (
    <Dialog
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        ref={ref}
        showCloseButton={false}
        aria-describedby={undefined}
        onInteractOutside={(e) => {
          if (item.kind === "window") e.preventDefault();
        }}
        className={`mod-layout layout-window layout-${item.kind} ${item.frame === false ? "window-frameless" : ""}`}
        style={{
          ...theme,
          left: item.x ?? 40,
          top: `max(calc(var(--window-titlebar-height,0px) + var(--pa-controls-height,52px)), ${item.y ?? 60}px)`,
          width: item.width ?? 520,
          height: item.height ?? 400,
          transform: "none",
          zIndex: 20 + front / 1000000,
        }}
        onPointerDownCapture={() => setFront(Date.now() % 100000)}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
        }}
        onPointerUp={() => {
          if (ref.current) {
            const r = ref.current.getBoundingClientRect();
            if (
              Math.abs(r.width - (item.width ?? 520)) > 2 ||
              Math.abs(r.height - (item.height ?? 400)) > 2
            )
              onChange({ ...item, width: r.width, height: r.height });
          }
        }}
      >
        <header
          tabIndex={0}
          aria-label="移动窗口，使用方向键"
          onKeyDown={(e) => {
            if (!e.key.startsWith("Arrow")) return;
            e.preventDefault();
            const step = e.shiftKey ? 50 : 10;
            onChange({
              ...item,
              x: Math.max(
                0,
                Math.min(
                  innerWidth - 160,
                  (item.x ?? 40) +
                    (e.key === "ArrowLeft"
                      ? -step
                      : e.key === "ArrowRight"
                        ? step
                        : 0),
                ),
              ),
              y: Math.max(
                0,
                Math.min(
                  innerHeight - 80,
                  (ref.current?.getBoundingClientRect().top ?? item.y ?? 60) +
                    (e.key === "ArrowUp"
                      ? -step
                      : e.key === "ArrowDown"
                        ? step
                        : 0),
                ),
              ),
            });
          }}
          onPointerDown={drag}
        >
          <DialogTitle>{item.title ?? item.node.title ?? "窗口"}</DialogTitle>
          <button type="button" aria-label="关闭窗口" onClick={close}>
            关闭
          </button>
        </header>
        <div className="layout-window-content">{children}</div>
        {item.kind === "window" && (
          <button
            type="button"
            className="window-resize-handle"
            aria-label="调整窗口大小，使用方向键"
            onPointerDown={resize}
            onKeyDown={(e) => {
              if (!e.key.startsWith("Arrow")) return;
              e.preventDefault();
              const step = e.shiftKey ? 50 : 10;
              onChange({
                ...item,
                width: Math.max(
                  160,
                  Math.min(
                    innerWidth,
                    (item.width ?? 520) +
                      (e.key === "ArrowLeft"
                        ? -step
                        : e.key === "ArrowRight"
                          ? step
                          : 0),
                  ),
                ),
                height: Math.max(
                  100,
                  Math.min(
                    innerHeight,
                    (item.height ?? 400) +
                      (e.key === "ArrowUp"
                        ? -step
                        : e.key === "ArrowDown"
                          ? step
                          : 0),
                  ),
                ),
              });
            }}
          >
            ↘
          </button>
        )}
      </DialogContent>
    </Dialog>
  );
}

function LayoutSplit({
  node,
  narrow,
  children,
  onChange,
}: {
  node: LayoutNode;
  narrow: boolean;
  children: ReactNode[];
  onChange: (sizes: Record<string, LayoutNode["size"]>) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const group = useRef<GroupImperativeHandle>(null);
  const panels = useMemo(
    () => node.children?.filter((c) => !c.hidden) ?? [],
    [node.children],
  );
  const horizontal = node.type === "row" && !narrow;
  const gap = node.gap ?? 8;
  const spacer = panels.every((c) => c.size && "px" in c.size);
  let spacerId = `${node.id}:space`;
  while (panels.some((c) => c.id === spacerId)) spacerId += ":";

  useLayoutEffect(() => {
    const el = element.current;
    if (!el) return;
    const measure = () => {
      const total =
        (horizontal ? el.clientWidth : el.clientHeight) -
        gap * (panels.length - 1);
      if (total <= 0) return;
      const fixed = panels.reduce(
          (sum, c) => sum + (c.size && "px" in c.size ? c.size.px : 0),
          0,
        );
      const weights = panels.reduce(
          (sum, c) =>
            sum + (c.size && "px" in c.size ? 0 : (c.size?.weight ?? 1)),
          0,
        );
      const remaining = Math.max(0, total - fixed);
      const layout = Object.fromEntries(
        panels.map((c) => [
          c.id,
          c.size && "px" in c.size
            ? (100 * c.size.px) / total
            : (100 * remaining * (c.size?.weight ?? 1)) /
              Math.max(1, weights) /
              total,
        ]),
      );
      if (spacer) layout[spacerId] = (100 * remaining) / total;
      group.current?.setLayout(layout);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [panels, horizontal, gap, spacer, spacerId]);
  return (
    <div className="layout-split-shell" ref={element}>
      <ResizablePanelGroup
        groupRef={group}
        orientation={horizontal ? "horizontal" : "vertical"}
        className="layout-split"
        disabled={node.resizable === false}
        onLayoutChanged={(sizes, meta) => {
          if (!meta.isUserInteraction) return;
          const el = element.current;
          if (!el) return;
          const total =
            (horizontal ? el.clientWidth : el.clientHeight) -
            gap * (panels.length - 1);
          onChange(
            Object.fromEntries(
              panels.map((c) => [
                c.id,
                c.size && "px" in c.size
                  ? { px: Math.max(0, (total * (sizes[c.id] ?? 0)) / 100) }
                  : { weight: Math.max(0.001, sizes[c.id] ?? 1) },
              ]),
            ),
          );
        }}
      >
        {panels.flatMap((c, index) => [
          index > 0 ? (
            <ResizableSeparator
              key={`handle:${c.id}`}
              className="layout-divider"
              style={{ flexBasis: gap, display: "grid", placeItems: "center" }}
            >
              <span
                style={{
                  pointerEvents: "none",
                  background: node.divider?.color ?? "#c9d6e5",
                  width: horizontal ? (node.divider?.width ?? 1) : "100%",
                  height: horizontal ? "100%" : (node.divider?.width ?? 1),
                }}
              />
            </ResizableSeparator>
          ) : null,
          <ResizablePanel
            id={c.id}
            key={c.id}
            minSize={!narrow && c.min !== undefined ? `${c.min}px` : "0%"}
            maxSize={c.max !== undefined ? `${c.max}px` : undefined}
          >
            {children[index]}
          </ResizablePanel>,
        ])}
        {spacer && <ResizablePanel id={spacerId} minSize="0%" />}
      </ResizablePanelGroup>
    </div>
  );
}
