# 实施计划 —— 「文件变更」面板：提交历史与版本恢复

- [x] 1. 后端只读接口
  - `GET /git/log` 分页提交列表（--topo-order、--exclude=refs/blade/*、skip 游标）
  - `GET /git/commits/{sha}` numstat 文件清单（500 条截断、binary 标记、sha 校验）
  - `GET /git/commits/{sha}/diff` 单文件 diff + 共用截断闸（binary / 200KB / 5000 行）
  - 现有 `/git/diff` 接入同一截断闸
  - pytest：分页、numstat 解析、截断、非法 sha
  - _需求：2、3、4_

- [x] 2. 泳道算法与虚拟列表
  - 新增 `git-graph-lanes.ts` 纯函数（支持分页续算）+ 单测
  - 引入 `@tanstack/react-virtual`，GraphRow 固定行高渲染 SVG 泳道 + 说明 + 徽章
  - `useInfiniteQuery` 滚动加载，sha 去重
  - _需求：2_

- [x] 3. GitPanel 布局改造与节点交互
  - 面板改上下两段（上段保留未提交变更/提交，下段 GRAPH），各自独立滚动
  - hover tooltip（本地数据）；点击展开提交详情（懒查文件清单）；点击文件懒查 diff
  - DiffView 支持 binary / truncated 提示
  - 变更行移除裸 XY 状态码，文案业务化
  - _需求：1、3、4、6_

- [x] 4. 恢复到历史版本
  - 提交详情内「恢复到这个版本」+ 二次确认
  - `addDraftAppend` 预填恢复指令到当前会话；无活跃会话时禁用
  - _需求：5_

- [x] 5. 老版布局清理
  - 删除非 canonical 路由的全屏 Tab 布局、TABS、getProjectTabPath
  - `/agent-board/:id/...` 重定向到 `/p/:id/...`
  - _需求：7_

- [x] 6. 验证与收尾
  - `uv run pytest`、`pnpm typecheck`、`pnpm lint`、ruff
  - 大仓库（本仓库数千 commit）手工验证滚动/分页/大 diff 截断
  - adversarial-review 检查修复
  - _需求：全部_
