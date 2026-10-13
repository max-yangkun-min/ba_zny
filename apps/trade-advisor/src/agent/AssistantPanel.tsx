import ModalShell, { useDialogFocus } from "../components/ModalShell";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentSession, ModelOption, SessionInfo } from "@blade-hq/agent-client";
import {
  BA_URL_STORAGE_KEY,
  CHAT_WIDTH_KEY,
  MODEL_STORAGE_KEY,
  baUrl,
  baUrlLoadErrorFinal,
  client,
  loadPreferredModel,
  resetBaUrl,
  saveBaUrl,
  savePreferredModel,
} from "../blade";
import { SOLUTION_ID, buildSessionDefinition, solutionIdForUser } from "./solution";
import { declareSessionApp } from "./context";

const ChatSurface = lazy(() => import("./ChatSurface"));

const MIN_WIDTH = 320;
const DEFAULT_WIDTH = 400;
const NARROW_QUERY = "(max-width: 1023px)";

const clampWidth = (px: number) =>
  Math.min(Math.max(px, MIN_WIDTH), Math.max(MIN_WIDTH, Math.round(window.innerWidth / 2)));

function loadWidth(): number {
  try {
    const raw = localStorage.getItem(CHAT_WIDTH_KEY);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) return clampWidth(parsed);
  } catch { /* 存储不可用时用默认宽度 */ }
  return DEFAULT_WIDTH;
}

function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia(NARROW_QUERY).matches
  );
  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY);
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

/**
 * 默认界面布局：左边业务界面、右边对话面板、中间可拖动分割线。
 * 视口 < 1024px 时对话面板改为覆盖式全宽抽屉，分割线隐藏。
 */
export default function AssistantPanel({
  children,
  open,
  onToggle,
}: {
  children: ReactNode;
  open: boolean;
  onToggle: (open: boolean) => void;
}) {
  const narrow = useIsNarrow();
  const [width, setWidth] = useState(loadWidth);
  const widthRef = useRef(width);
  widthRef.current = width;

  const persistWidth = useCallback((px: number) => {
    try { localStorage.setItem(CHAT_WIDTH_KEY, String(px)); } catch { /* 存储不可用时忽略 */ }
  }, []);

  const startResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    document.body.style.userSelect = "none";
    const startX = event.clientX;
    const startWidth = widthRef.current;
    const onMove = (moveEvent: PointerEvent) => {
      // 面板在右边：指针左移变宽
      setWidth(clampWidth(startWidth + (startX - moveEvent.clientX)));
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      document.body.style.userSelect = "";
      try { persistWidth(widthRef.current); } catch { /* 忽略 */ }
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
  }, [persistWidth]);

  const resetWidth = useCallback(() => {
    setWidth(DEFAULT_WIDTH);
    persistWidth(DEFAULT_WIDTH);
  }, [persistWidth]);

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    setWidth((w) => {
      const next = clampWidth(w + (event.key === "ArrowLeft" ? 16 : -16));
      persistWidth(next);
      return next;
    });
  }, [persistWidth]);

  const overlay = narrow;
  const dialogRef = useDialogFocus(open && overlay, () => onToggle(false));

  return (
    <div className="h-full flex bg-canvas min-w-0">
      <div className="flex-1 min-w-0 flex flex-col">{children}</div>

      {open && !overlay && (
        <div
          className="blade-resizer text-ink-900 shrink-0"
          role="separator"
          aria-orientation="vertical"
          tabIndex={0}
          onPointerDown={startResize}
          onDoubleClick={resetWidth}
          onKeyDown={onKeyDown}
          title="拖动调整宽度，双击恢复默认"
        />
      )}

      {open && (
        <aside
          ref={dialogRef}
          role={overlay ? "dialog" : undefined}
          aria-modal={overlay ? true : undefined}
          aria-label="AI 助手"
          tabIndex={-1}
          className={
            overlay
              ? "assistant-overlay fixed inset-0 z-40 bg-white flex flex-col"
              : "shrink-0 bg-white border-l border-line flex flex-col h-full"
          }
          style={overlay ? undefined : { width: `${width}px` }}
        >
          <ChatPanel onClose={() => onToggle(false)} overlay={overlay} />
        </aside>
      )}
    </div>
  );
}

// ---------------- 对话面板 ----------------

type PanelState =
  | { kind: "no-url"; error: string }
  | { kind: "need-auth" }
  | { kind: "loading-session" }
  | { kind: "ready"; sessionId: string }
  | { kind: "error"; error: string };

function ChatPanel({ onClose, overlay }: { onClose: () => void; overlay: boolean }) {
  const [panel, setPanel] = useState<PanelState>(() =>
    !client ? { kind: "no-url", error: baUrlLoadErrorFinal || "Blade Agent 服务地址未配置" } : { kind: "need-auth" }
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [currentTitle, setCurrentTitle] = useState("新对话");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [authed, setAuthed] = useState<boolean>(() => {
    try { return !!client?.hasToken?.(); } catch { return false; }
  });
  const sessionRef = useRef<AgentSession | null>(null);

  // 拉历史会话：只列本应用 Solution 下、且属于当前登录用户的会话
  // （solution_id 按用户隔离，不同应用用户互相看不到对方的对话）
  const loadSessions = useCallback(async (): Promise<SessionInfo[]> => {
    if (!client || !authed) return [];
    try {
      const page = await client.sessions.listSessionsPaginated({
        limit: 30,
        offset: 0,
        solution_id: solutionIdForUser(),
      });
      setSessions(page?.items ?? []);
      return page?.items ?? [];
    } catch (error) {
      setActionError(errorText(error, "历史会话列表加载失败"));
      return [];
    }
  }, [authed]);

  // 有 token 时自动带入最近一次会话（不要每次进应用都自动新建会话）
  useEffect(() => {
    if (!client || !authed) return;
    let cancelled = false;
    (async () => {
      setPanel({ kind: "loading-session" });
      const items = await loadSessions();
      if (cancelled) return;
      const latest = items?.[0];
      if (latest) {
        setCurrentTitle(titleOf(latest));
        setPanel({ kind: "ready", sessionId: latest.id });
      } else {
        setPanel({ kind: "need-auth" }); // 无历史会话：展示新建引导
      }
    })();
    return () => { cancelled = true; };
  }, [authed, loadSessions]);

  const connect = useCallback(async () => {
    if (!client) return;
    setActionError(null);
    setBusy(true);
    try {
      await client.auth.login();
      setAuthed(true);
    } catch (error) {
      setActionError(errorText(error, "授权未完成"));
    } finally {
      setBusy(false);
    }
  }, []);

  const newChat = useCallback(async () => {
    if (!client) return;
    setMenuOpen(false);
    setActionError(null);
    setBusy(true);
    try {
      const model = loadPreferredModel() || (await defaultModel());
      const session = await client.sessions.create(
        buildSessionDefinition({ model: model || undefined, intent: "股票分析助手" })
      );
      sessionRef.current = session;
      await declareSessionApp(session);
      setCurrentTitle("新对话");
      setPanel({ kind: "ready", sessionId: session.sessionId });
      void loadSessions();
    } catch (error) {
      setActionError(errorText(error, "会话创建失败"));
    } finally {
      setBusy(false);
    }
  }, [loadSessions]);

  const openSession = useCallback(async (id: string) => {
    setMenuOpen(false);
    setActionError(null);
    const meta = sessions.find((s) => s.id === id);
    setCurrentTitle(meta ? titleOf(meta) : "历史对话");
    setPanel({ kind: "ready", sessionId: id });
  }, [sessions]);

  const handleSessionReady = useCallback(async (session: AgentSession) => {
    sessionRef.current = session;
    await declareSessionApp(session);
  }, []);

  // 会话标题由服务端在第一轮对话后生成，打开菜单时重新拉一次
  useEffect(() => {
    if (!menuOpen) return;
    void loadSessions().then((items) => {
      const current = panel.kind === "ready" ? panel.sessionId : undefined;
      const meta = items.find((s) => s.id === current);
      if (meta) setCurrentTitle(titleOf(meta));
    });
  }, [menuOpen, loadSessions, panel]);

  const showSettings = (
    <SettingsDialog
      open={settingsOpen}
      onClose={() => setSettingsOpen(false)}
      authed={authed}
    />
  );

  return (
    <>
      {/* 面板工具条：会话菜单（左）· 标题（中）· 设置（右） */}
      <div className="h-11 shrink-0 border-b border-line flex items-center gap-1 px-2">
        <button
          className="btn-ghost !px-2 !text-base"
          title="会话菜单"
          aria-label="会话菜单"
          onClick={() => setMenuOpen((v) => !v)}
        >
          ☰
        </button>
        <div className="flex-1 min-w-0 text-center text-xs text-ink-700 truncate" title={currentTitle}>
          {currentTitle}
        </div>
        <button
          className="btn-ghost !px-2 !text-base"
          title="设置"
          aria-label="设置"
          onClick={() => setSettingsOpen(true)}
        >
          ⚙
        </button>
        {overlay && (
          <button className="btn-ghost !px-2 !text-xs" onClick={onClose} aria-label="关闭助手">✕</button>
        )}
      </div>

      {menuOpen && (
        <div className="border-b border-line bg-canvas-soft max-h-72 overflow-y-auto">
          <button
            className="w-full text-left px-3 py-2 text-xs font-medium text-brand hover:bg-white border-b border-line"
            onClick={() => void newChat()}
            disabled={busy || !authed}
          >
            ＋ 新建对话
          </button>
          {sessions.length === 0 && (
            <div className="px-3 py-2 text-2xs text-ink-400">暂无历史对话</div>
          )}
          {sessions.map((s) => {
            const active = panel.kind === "ready" && panel.sessionId === s.id;
            return (
              <button
                key={s.id}
                className={`w-full text-left px-3 py-2 text-xs hover:bg-white flex items-center gap-2 border-b border-line/60 ${active ? "text-brand font-medium" : "text-ink-700"}`}
                onClick={() => void openSession(s.id)}
              >
                <span className="truncate flex-1">{titleOf(s)}</span>
                <span className="text-2xs text-ink-400 shrink-0">{relativeTime(s.updated_at)}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col">
        {actionError && (
          <div className="px-3 py-2 text-2xs text-red-700 bg-red-50 border-b border-red-100 break-all">
            {actionError}
            <button className="ml-2 underline" onClick={() => setSettingsOpen(true)}>检查设置</button>
          </div>
        )}

        {panel.kind === "no-url" && (
          <Notice
            title="未配置 Blade Agent 服务地址"
            detail={panel.error}
            actionLabel="打开设置"
            onAction={() => setSettingsOpen(true)}
          />
        )}

        {panel.kind === "need-auth" && !authed && (
          <Notice
            title="尚未连接 Blade Agent"
            detail={`服务地址 ${baUrl || "（未配置）"}`}
            actionLabel={busy ? "等待授权…" : "连接 Blade Agent"}
            onAction={() => void connect()}
            disabled={busy || !client}
          />
        )}

        {panel.kind === "need-auth" && authed && (
          <Notice
            title="暂无对话"
            detail="点击下方按钮创建第一个对话；也可以从会话菜单打开历史对话。"
            actionLabel={busy ? "创建中…" : "新建对话"}
            onAction={() => void newChat()}
            disabled={busy}
          />
        )}

        {panel.kind === "loading-session" && (
          <div className="p-4 text-xs text-ink-500">正在载入会话…</div>
        )}

        {panel.kind === "ready" && (
          <Suspense fallback={<div className="p-4 text-xs">正在加载助手…</div>}>
          <ChatSurface
            key={panel.sessionId}
            sessionId={panel.sessionId}
            onSessionReady={(session) => void handleSessionReady(session)}
            placeholder="问 AI：今天大盘环境怎么样？哪些板块明天可能有表现？"
            theme="light"
          />
          </Suspense>
        )}
      </div>
      {showSettings}
    </>
  );
}

async function defaultModel(): Promise<string> {
  if (!client) return "";
  try {
    const catalog = await client.models.list();
    return catalog.default || "";
  } catch {
    return "";
  }
}

function Notice({
  title,
  detail,
  actionLabel,
  onAction,
  disabled,
}: {
  title: string;
  detail?: string;
  actionLabel: string;
  onAction: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="p-4 text-sm text-ink-700">
      <div className="font-medium">{title}</div>
      {detail && <div className="text-xs mt-1 text-ink-500 break-all">{detail}</div>}
      <button className="btn-primary mt-3 !text-xs" onClick={onAction} disabled={disabled}>
        {actionLabel}
      </button>
    </div>
  );
}

// ---------------- 设置弹窗：服务地址 + 对话模型 ----------------

function SettingsDialog({ open, onClose, authed }: { open: boolean; onClose: () => void; authed: boolean }) {
  const [urlDraft, setUrlDraft] = useState(baUrl);
  const [urlError, setUrlError] = useState(baUrlLoadErrorFinal);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [model, setModel] = useState(loadPreferredModel());
  const [catalogError, setCatalogError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrlDraft(baUrl);
    setUrlError(baUrlLoadErrorFinal);
    setModel(loadPreferredModel());
    if (!client || !authed) return;
    let cancelled = false;
    (async () => {
      try {
        const catalog = await client!.models.list();
        if (cancelled) return;
        setModels(catalog.models ?? []);
        setModel((prev) => prev || catalog.default || "");
        setCatalogError(null);
      } catch (error) {
        if (!cancelled) setCatalogError(errorText(error, "模型目录加载失败"));
      }
    })();
    return () => { cancelled = true; };
  }, [open, authed]);

  if (!open) return null;

  const applyUrl = () => {
    try {
      saveBaUrl(urlDraft); // 保存后刷新页面，按新地址重建唯一客户端
    } catch (error) {
      setUrlError(errorText(error, "服务地址无效"));
    }
  };

  const applyReset = () => {
    try {
      resetBaUrl();
    } catch (error) {
      setUrlError(errorText(error, "无法清除已保存的服务地址"));
    }
  };

  return (
    <ModalShell onClose={onClose} label="AI 助手设置" className="max-w-md p-5">
        <div className="text-sm font-semibold text-ink-900 mb-3">AI 助手设置</div>

        <label className="label" htmlFor="blade-ba-url">Blade Agent 服务地址</label>
        <input
          id="blade-ba-url"
          className="input"
          value={urlDraft}
          onChange={(e) => setUrlDraft(e.target.value)}
          placeholder="https://agent.bladeai.com.cn"
        />
        <div className="text-2xs text-ink-500 mt-1 break-all">
          当前生效：<code>{baUrl || "（未配置）"}</code>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <button className="btn-line !text-xs" onClick={applyUrl}>保存</button>
          <button className="btn-line !text-xs" onClick={applyReset}>恢复默认</button>
        </div>
        {urlError && <div className="text-2xs text-red-600 mt-2" role="alert">{urlError}</div>}

        <div className="mt-4 pt-4 border-t border-line">
          <label className="label" htmlFor="blade-model">对话模型</label>
          <input id="blade-model" className="input" value={loadPreferredModel()} readOnly />
          <div className="text-2xs text-ink-500 mt-1">所有新建分析与对话会话固定使用此模型。</div>
          {catalogError && <div className="text-2xs text-red-600 mt-1">{catalogError}</div>}
        </div>

        <div className="mt-5 flex justify-end">
          <button className="btn-primary !text-xs" onClick={onClose}>完成</button>
        </div>
    </ModalShell>
  );
}

// ---------------- 小工具 ----------------

function titleOf(session: SessionInfo): string {
  return (session.intent || "").trim() || "新对话";
}

function relativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Date.now() - ts;
  const min = Math.floor(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

function errorText(error: unknown, fallback: string): string {
  const detail = error instanceof Error ? error.message : String(error ?? "");
  return detail ? `${fallback}：${detail}` : fallback;
}

export const _storageKeys = { BA_URL_STORAGE_KEY, MODEL_STORAGE_KEY, CHAT_WIDTH_KEY };
export { useMemo };
