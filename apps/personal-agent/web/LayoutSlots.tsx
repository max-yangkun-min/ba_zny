import {
  Component,
  createContext,
  useContext,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
const Slots = createContext<{
  enabled: boolean;
  get: (id: string) => HTMLDivElement;
  park: () => HTMLDivElement | null;
  release: (id: string, node: HTMLDivElement) => void;
} | null>(null);
// Keep React owners and DOM nodes stable while the layout moves their presentation.
export function LayoutProvider({
  enabled,
  children,
}: { enabled: boolean; children: ReactNode }) {
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const parking = useRef<HTMLDivElement>(null);
  const [get] = useState(() => (id: string) => {
    let node = nodes.current.get(id);
    if (!node) {
      node = document.createElement("div");
      node.className = "layout-content";
      node.dataset.content = id;
      nodes.current.set(id, node);
    }
    return node;
  });
  const [park] = useState(() => () => parking.current);
  const [release] = useState(() => (id: string, node: HTMLDivElement) => {
    if (
      nodes.current.get(id) === node &&
      node.parentElement === parking.current &&
      !node.childNodes.length
    ) {
      node.remove();
      nodes.current.delete(id);
    }
  });
  return (
    <Slots.Provider value={{ enabled, get, park, release }}>
      {children}
      <div ref={parking} hidden aria-hidden="true" className="layout-parking" />
    </Slots.Provider>
  );
}
function relocate(parent: HTMLElement, node: HTMLElement) {
  if (node.parentElement === parent) return;
  // moveBefore preserves iframe documents, focus and selection on supported browsers.
  if ("moveBefore" in parent && node.isConnected && parent.isConnected)
    (
      parent as HTMLElement & { moveBefore: (n: Node, b: Node | null) => void }
    ).moveBefore(node, null);
  else parent.append(node);
}
export function LayoutMount({ name }: { name: string }) {
  const context = useContext(Slots);
  const ref = useRef<HTMLDivElement>(null);
  const get = context?.get;
  const park = context?.park;
  useLayoutEffect(() => {
    if (!get || !park || !ref.current) return;
    const target = ref.current;
    const node = get(name);
    relocate(target, node);
    return () => {
      const parking = park();
      if (node.parentElement === target && parking) relocate(parking, node);
    };
  }, [get, park, name]);
  return <div className="layout-mount" ref={ref} />;
}
export function LayoutSource({
  name,
  children,
}: { name: string; children: ReactNode }) {
  const context = useContext(Slots);
  const node = context?.get(name);
  const release = context?.release;
  useEffect(
    () => () => {
      if (node && release) release(name, node);
    },
    [node, release, name],
  );
  if (!context || !node) return children;
  return (
    <>
      {createPortal(children, node)}
      {!context.enabled && <LayoutMount name={name} />}
    </>
  );
}

export function LayoutBoundary({ children }: { children: ReactNode }) {
  return useContext(Slots) ? (
    children
  ) : (
    <LayoutProvider enabled>{children}</LayoutProvider>
  );
}

export const LayoutAppearance = createContext<unknown>(undefined);

export class ModFailureBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div role="alert" className="mod-load-error">
        工作界面未能加载。点击右上角“切换 Mod”，选择“默认助手”继续处理。
      </div>
    ) : (
      this.props.children
    );
  }
}

export function useModLayoutEnabled() {
  return !!useContext(Slots)?.enabled;
}
