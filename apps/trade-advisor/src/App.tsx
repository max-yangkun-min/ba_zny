import { Routes, Route, Outlet, useLocation, NavLink } from "react-router-dom";
import { useState, useEffect, useRef } from "react";
import SkillsPage from "./pages/Skills";
import RecommendPage from "./pages/Recommend";
import ReviewPage from "./pages/Review";
import HoldingsPage from "./pages/Holdings";
import DatasourcePage from "./pages/Datasource";
import Sidebar from "./components/Sidebar";
import { useAppData, reload } from "./store";
import { isAdmin, logout } from "./security";
import UsersPage from "./pages/Users";
import AssistantPanel from "./agent/AssistantPanel";

/** 路由 → 面包屑名称 */
const PAGE_NAMES: Record<string, string> = {
  "/recommend": "隔日上涨推荐",
  "/holdings": "持仓监控",
  "/review": "推荐复盘",
  "/skills": "Skill 库",
  "/datasource": "数据连接",
  "/users": "用户管理",
};

export default function App() {
  const { pathname } = useLocation();
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => { contentRef.current?.scrollTo({ top: 0 }); }, [pathname]);
  const { error: databaseError } = useAppData();
  const [offline, setOffline] = useState(!navigator.onLine);
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    window.addEventListener("online", update); window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);
  // AI 助手面板：默认收起，点右上按钮展开为右侧抽屉
  const [assistantOpen, setAssistantOpen] = useState(false);
  return (
    <div className="app-screen">
      <AssistantPanel open={assistantOpen} onToggle={setAssistantOpen}>
        <div className="h-full flex bg-white">
          {/* 侧边栏（桌面） */}
          <div className="hidden lg:flex">
            <Sidebar onAssistantClick={() => setAssistantOpen(false)} />
          </div>

          <main className="flex-1 flex flex-col min-w-0 min-h-0">
            {databaseError && <div role="alert" className="p-3 text-brand">数据库读取失败：{databaseError}<button className="btn-line ml-2" onClick={reload}>重试</button></div>}
            {offline && <div role="alert" className="p-3 bg-brand-soft text-brand">网络已断开，行情不可用；恢复网络后刷新。<button className="btn-line ml-2" onClick={() => location.reload()}>重试</button></div>}
            {/* 顶部栏 */}
            <header className="app-header h-14 shrink-0 flex items-center px-8 gap-3 border-b border-line bg-white">
              <Breadcrumb />
              <div className="ml-auto flex items-center gap-2">
                {isAdmin() && <NavLink className="btn-line !text-xs" to="/users">用户管理</NavLink>}
                <button className="btn-line !text-xs" onClick={logout}>退出登录</button>
                <button
                  className="btn-dark !text-xs !px-3"
                  onClick={() => setAssistantOpen(!assistantOpen)}
                  title="AI 助手（以当前登录用户身份运行，额度服务端强制）"
                >
                  {assistantOpen ? "收起助手" : "✦ AI 助手"}
                </button>
              </div>
            </header>

            {/* 内容区 */}
            <div ref={contentRef} className="app-content flex-1 min-h-0 overflow-y-auto">
              <div className="page-content px-8 py-7 max-w-[1400px]">
                <Routes>
                  <Route element={<Layout />}>
                    <Route index element={<RecommendPage />} />
                    <Route path="recommend" element={<RecommendPage />} />
                    <Route path="holdings" element={<HoldingsPage />} />
                    <Route path="review" element={<ReviewPage />} />
                    <Route path="skills" element={<SkillsPage />} />
                    <Route path="datasource" element={isAdmin() ? <DatasourcePage /> : <p role="alert">仅管理员可访问数据连接。</p>} />
                    <Route path="users" element={<UsersPage />} />
                  </Route>
                </Routes>
              </div>
              <Footer />
            </div>
          </main>

          {/* 移动端底部 Tab */}
          <MobileNav />
        </div>
      </AssistantPanel>
    </div>
  );
}

function Layout() {
  return <Outlet />;
}

/** 面包屑：工作空间 / 当前页 */
function Breadcrumb() {
  const { pathname } = useLocation();
  const name = PAGE_NAMES[pathname] ?? "隔日上涨推荐";
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="hidden sm:inline text-ink-400">工作空间</span>
      <span className="hidden sm:inline text-ink-300">/</span>
      <span className="text-ink-900 font-medium">{name}</span>
    </div>
  );
}

/** 页脚 */
function Footer() {
  return (
    <footer className="px-8 py-8 flex items-center justify-between text-2xs text-ink-400 border-t border-line mt-8">
      <span>一路长红 / 策略工作台</span>
      <span>A 股行情：通达信 · 资金/资讯：各页面标注实际来源 · 规则引擎六维评分 · 未经回测校准</span>
    </footer>
  );
}

/** 全天开放，无时间限制 */
export function isUsageWindowOpen(_date = new Date()) {
  return true;
}

// 移动端底部导航
function MobileNav() {
  const { pathname } = useLocation();
  const tabs = [
    { to: "/recommend", label: "推荐" },
    { to: "/holdings", label: "持仓" },
    { to: "/review", label: "复盘" },
    { to: "/skills", label: "Skill" },
    { to: "/datasource", label: "数据" },
  ];
  return (
    <nav aria-label="主导航" className="mobile-nav lg:hidden fixed bottom-0 left-0 right-0 z-30 bg-white border-t border-line flex safe-area-bottom">
      {tabs.filter(t => t.to !== "/datasource" || isAdmin()).map((t) => (
        <NavLink
          key={t.to}
          to={t.to}
          className={({ isActive }) =>
            `flex-1 flex flex-col justify-center gap-1 py-2 text-center text-xs ${
              isActive || (t.to === "/recommend" && pathname === "/") ? "text-brand font-medium" : "text-ink-500"
            }`
          }
        >
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={NAV_ICONS[t.to]} /></svg>
          {t.label}
        </NavLink>
      ))}
    </nav>
  );
}

const NAV_ICONS: Record<string, string> = {
  "/recommend": "M4 17l5-5 4 3 7-9 M14 6h6v6",
  "/holdings": "M4 9h16v11H4z M8 9V5h8v4 M4 13h16",
  "/review": "M5 4h14v16H5z M8 9h8 M8 13h8 M8 17h4",
  "/skills": "M4 5h6l2 2 2-2h6v14h-6l-2 2-2-2H4z M12 7v14",
  "/datasource": "M4 6c0-4 16-4 16 0s-16 4-16 0 M4 6v12c0 4 16 4 16 0V6 M4 12c0 4 16 4 16 0",
};
