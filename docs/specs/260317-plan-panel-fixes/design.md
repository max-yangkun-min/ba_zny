# 技术设计

## 问题 1：右侧规划面板高度不足

### 根因

`PlanVisualization.tsx:107` 的最外层容器缺少 `h-full`：

```tsx
<div className="flex flex-col gap-4 overflow-hidden rounded-2xl border ...">
```

对比其他面板（BackgroundTaskPanel、SkillBrowser）均使用了 `h-full`。

内部 Phase 内容容器使用 `min-h-[360px]` 硬编码高度（第 213 行），不会填满可用空间。

### 修复方案

1. PlanVisualization 最外层 `div` 添加 `h-full`
2. Phase 内容区域 `min-h-[360px]` → `flex-1 min-h-0`，配合 flex 布局填满剩余高度
3. Phase 3 的 PlanTree 容器与 Phase 1/2 保持一致，也使用 `absolute inset-0 overflow-y-auto`

### 修改文件

- `web/packages/core/src/components/plan/PlanVisualization.tsx`

## 问题 2：去除动画延迟

### 根因

`use-phase-timeline.ts` 包含多个延迟常量驱动的三阶段动画：
- `POOL_DISPLAY_DURATION = 800ms`
- `SKILL_APPEAR_INTERVAL = 400ms`（每个搜索结果逐个出现）
- `SKILL_EXPAND_DURATION = 600ms`（每个技能展开）
- `PHASE_PAUSE = 500ms`（阶段间暂停）
- `TREE_LEVEL_INTERVAL = 500ms`（树逐层展开）

### 修复方案

完全去除 `usePhaseTimeline` hook。PlanVisualization 不再有 phase 状态机，直接根据数据存在性渲染最终状态：
- 有 `searchResults` → 显示 SkillDiscovery（完整状态）
- 有 `selectedSkills` → 显示 SkillAnalysis（全部展开）
- 有 `variants` → 显示 PlanTree（全部深度可见）
- `hasPlanContent && variants.length === 0` → 在 Phase 3 标签显示"计划解析中..."占位

Phase 指示器栏保留，但改为纯导航功能（点击切换查看三个阶段的数据），不再有"当前阶段"动画概念。

**替代状态源**：去掉 `usePhaseTimeline` 后，用简单的 `useState<number>` 替代 tab 选择。
- `currentIdx`：改为根据数据可用性自动计算最新阶段（有 variants → 2，有 selectedSkills → 1，有 searchResults → 0）
- `autoPlay` / "跳过动画" 按钮：不再需要，直接删除
- `defaultExpanded`（PlanningLog）：改为根据 session 状态判断（running/waiting → true，其他 → false）
- PlanDevPage 的 `autoPlay` 切换按钮和 `downloadPlanLog` 按钮：保留 debug-log.ts，简化 PlanDevPage（去掉 autoPlay 切换，保留导出日志按钮）

子组件清理：
- SkillDiscovery：去掉 `discoverStep`、`visibleSearchResults`、`visibleSelections` 参数，始终显示完整数据
- SkillAnalysis：去掉 `expandedCount` 参数，始终全部展开
- PlanTree：去掉 `visibleDepth` 参数，始终显示全部深度；去掉 `transition-opacity duration-500` 的淡入动画

### 修改文件

- `web/packages/core/src/components/plan/PlanVisualization.tsx` — 去掉 usePhaseTimeline 调用，简化渲染逻辑
- `web/packages/core/src/components/plan/hooks/use-phase-timeline.ts` — 删除整个文件
- `web/packages/core/src/components/plan/phases/SkillDiscovery.tsx` — 简化 props，去掉动画相关逻辑
- `web/packages/core/src/components/plan/phases/SkillAnalysis.tsx` — 简化 props，去掉展开动画
- `web/packages/core/src/components/plan/phases/PlanTree.tsx` — 简化 props，去掉深度渐现逻辑
- `web/packages/core/src/components/plan/debug-log.ts` — 保留（被 PlanDevPage 和公开导出依赖）
- `web/apps/web/src/pages/PlanDevPage.tsx` — 去掉 autoPlay 切换，保留导出日志按钮

## 问题 3：远程技能树构建失败

### 根因

技能正文中的引用是裸名 `[[战场态势获取]]`，但远程 registry API 需要完整路径 `default/战场态势获取`。

`_resolve_body` → `get_body` → `fetch_remote_content("战场态势获取")` 请求 `/skills/战场态势获取` 返回 404。

### 修复方案

1. **去除 `allow_remote` 参数**：`build_skill_tree` 和 `_resolve_body` 始终允许远程解析。本项目尚未发布，不需要考虑离线场景，所有 feature 面向远程技能设计。
2. **传递 namespace 前缀**：`build_skill_tree` 从 `skill_name`（如 `default/_通用作战筹划`）提取 namespace 前缀（`default/`），传递给 `_build_tree_recursive`
3. **`_resolve_body` 优先使用 namespace 前缀解析**：避免裸名优先导致本地同名技能误绑定远程 namespace

具体逻辑：
```python
def _extract_namespace(self, skill_name: str) -> str:
    """Extract namespace prefix from skill_name, e.g. 'default/_foo' -> 'default/'."""
    idx = skill_name.rfind("/")
    return skill_name[: idx + 1] if idx >= 0 else ""
```

`_resolve_body(name, namespace)` 解析顺序（namespace 优先）：
1. 检查 `_body_cache[namespace + name]` 或 `_body_cache[name]`
2. 如果 namespace 非空，尝试 `get_body(namespace + name)` → 可能触发 `fetch_remote_content(namespace + name)`
3. 回退到 `get_body(name)` → 可能触发 `fetch_remote_content(name)`
4. 全部失败返回 None

### 修改文件

- `core/src/blade_agent/core/skill_registry.py` — 修改 `build_skill_tree`、`_resolve_body`、`_build_tree_recursive`
- `core/src/blade_agent/core/executor/tools.py` — 简化 `get_skill_content_impl` 调用（去掉 allow_remote 参数）
- `tests/test_skill_tree.py` — 更新测试，去掉 allow_remote 相关用例，新增 namespace 解析测试
