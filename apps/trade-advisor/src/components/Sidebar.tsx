// ============================================================
// 侧边栏（参考稿：一路长红 风格）
// - 顶部品牌区：红色方形 logo + 中英名称
// - 菜单分组：投资工作台 / 数据连接
// - 选中态：浅红底 + 红字
// - 底部：我的工作空间
// ============================================================

import { isAdmin } from "../security";
import { NavLink } from "react-router-dom";
import { useAppData } from "../store";

export default function Sidebar({ onAssistantClick }: { onAssistantClick?: () => void }) {
  const { skills } = useAppData();

  return (
    <aside className="w-[248px] shrink-0 bg-canvas-side border-r border-line flex flex-col">
      {/* 品牌区 */}
      <div className="px-6 pt-7 dataClient-6">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded bg-brand flex items-center justify-center shrink-0">
            <span className="text-white text-lg font-semibold leading-none">红</span>
          </div>
          <div className="min-w-0">
            <div className="text-base font-semibold text-ink-900 leading-tight">一路长红</div>
            <div className="text-[10px] text-ink-400 tracking-[0.12em] leading-tight mt-0.5">ALL THE WAY UP</div>
          </div>
        </div>
      </div>

      {/* 菜单 */}
      <nav className="flex-1 overflow-y-auto px-3">
        <Group title="投资工作台">
          <Item to="/recommend" label="隔日上涨推荐" />
          <Item to="/holdings" label="持仓监控" />
          <Item to="/review" label="推荐复盘" />
          <Item to="/skills" label="Skill 库" badge={skills.length} />
        </Group>

        {isAdmin() && <Group title="管理">
          <Item to="/datasource" label="数据连接" />
          <Item to="/users" label="用户管理" />
        </Group>}
      </nav>

      {/* 底部：工作空间 */}
      <div className="px-3 dataClient-4 pt-3 border-t border-line">
        <button
          className="w-full flex items-center gap-3 px-3 py-2.5 rounded hover:bg-canvas-soft transition-colors text-left"
          onClick={onAssistantClick}
        >
          <span className="w-9 h-9 rounded-full bg-ink-900 text-white flex items-center justify-center text-sm shrink-0">
            Y
          </span>
          <span className="min-w-0">
            <span className="block text-sm text-ink-900 leading-tight">我的工作空间</span>
            <span className="block text-[10px] text-ink-400 mt-0.5">个人策略工作台</span>
          </span>
        </button>
      </div>
    </aside>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-5">
      <div className="px-4 dataClient-2 text-[10px] tracking-[0.1em] text-ink-400">{title}</div>
      <ul className="space-y-0.5">{children}</ul>
    </div>
  );
}

function Item({ to, label, badge }: { to: string; label: string; badge?: number }) {
  return (
    <li>
      <NavLink
        to={to}
        className={({ isActive }) =>
          `flex items-center gap-2.5 px-4 py-2.5 text-sm rounded transition-colors ${
            isActive
              ? "bg-brand-soft text-brand font-medium"
              : "text-ink-600 hover:bg-canvas-soft hover:text-ink-900"
          }`
        }
      >
        <span className="flex-1">{label}</span>
        {badge !== undefined && badge > 0 && (
          <span className="text-[10px] text-ink-400">{badge}</span>
        )}
      </NavLink>
    </li>
  );
}
