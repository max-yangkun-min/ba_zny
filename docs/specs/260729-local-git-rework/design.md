# 技术设计 —— 「文件变更」面板：提交历史与版本恢复

## 架构概览

```mermaid
flowchart LR
  subgraph web
    GP[GitPanel 上段：未提交变更（现有）]
    GG[GitGraph 下段：提交历史（新增）]
    CI[Socket（直发恢复指令）]
  end
  subgraph server
    S1[GET git/log 分页提交列表]
    S2[GET git/commits/sha 文件清单]
    S3[GET git/commits/sha/diff 单文件 diff]
    S4[GET git/diff 未提交 diff（现有，补截断闸）]
  end
  GG -->|useInfiniteQuery| S1
  GG -->|点击节点| S2
  GG -->|点击文件| S3
  GP --> S4
  GG -->|恢复到这个版本| CI
```

不新增任何写操作接口；恢复动作只是向当前会话直接发送一条指令消息，执行由智能体完成
（Agent-native：平台只提供只读观测，业务判断交给智能体）。

## 后端设计（`server/routes/agent_board_git.py`）

三个新只读端点，全部复用现有 `_resolve_project_root` / `_run_git` / `_daemon_git`
双运行时模式与鉴权：

### 1. `GET /projects/{id}/git/log?cursor=<n>&limit=100`

```
git log --topo-order --exclude=refs/blade/* HEAD
    --skip=<cursor> -n <limit+1> -z
    --format=%H%x01%P%x01%an%x01%at%x01%D%x01%s%x01%b
```

- 只走 `HEAD` 所在历史线（需求 2.1），天然排除其他分支；`--exclude=refs/blade/*` 防御
  未来快照 ref 污染 decorations。
- 响应：`{commits: [{sha, parents, author, date, refs, subject, body}], next_cursor}`。
  `body` 截断到 1KB（tooltip 用）。多取 1 条判断是否还有下一页。
- cursor 用 `--skip` 偏移即可：历史在浏览期间新增提交只会造成一页边界重复，前端按 sha
  去重。<!-- ponytail: skip 偏移够用；将来要多分支再换 sha cursor -->

### 2. `GET /projects/{id}/git/commits/{sha}`

```
git show --numstat --format=%H%x01%an%x01%at%x01%s%x01%b -z <sha>
```

- 响应：`{sha, author, date, subject, body, files: [{path, additions, deletions, binary}],
  truncated_files: N}`；文件清单最多 500 条，`binary` 由 numstat 的 `-` 判定。
- `sha` 参数校验为 `^[0-9a-f]{7,40}$`，拒绝其他输入（防注入，git 参数前加 `--` 分隔）。

### 3. `GET /projects/{id}/git/commits/{sha}/diff?path=<p>`

```
git show <sha> -- <path>   （输出限流）
```

- 与现有 `/git/diff` 返回同构：`{type: "diff", content, truncated}`。
- 截断闸（新增共用帮助函数，`/git/diff` 一并接入，需求 4）：
  - numstat 判二进制 → `{type: "binary"}`，不读内容；
  - 输出超 200KB 或 5000 行 → 截断并 `truncated: true`。

## 前端设计

### 组件结构（2026-07-30 与用户确认改为两个独立页签，平面左右分栏）

```
右侧面板页签
├─ GitChangesPanel（「文件变更」页签）
│  ├─ 左栏：提交表单（说明 + 添加全部/提交）+ 变更文件列表
│  └─ 右栏：点击文件后展示 DiffView，默认空态提示
└─ GitHistoryPanel（「版本记录」页签）
   └─ GitGraphSection
      ├─ 左：虚拟列表（@tanstack/react-virtual，固定行高）
      │   └─ GraphRow：SVG 泳道段 + 说明 + 引用徽章 + 作者/相对时间
      └─ 右：CommitDetail（点击节点展开：文件清单 numstat + 「恢复到这个版本」+ DiffView）
```

### 泳道布局

单分支历史线（含 merge commit 的第二父线头）用极简 lane 算法：按 topo 序流式扫描，
维护活跃 lane 数组（列 = parent sha 等待位），每行输出 `{lane, 连线段}`；分页追加时从
上一页尾部状态继续，O(n·lanes)。纯函数放 `git-graph-lanes.ts`，配一个最小单测。

### 数据与性能

- `useInfiniteQuery` 拉 `git/log`，`getNextPageParam` 用 `next_cursor`；滚动接近底部
  （虚拟器 overscan 内出现最后一行哨兵）时 `fetchNextPage`。
- 虚拟列表只渲染视口行；hover tooltip 全用行内已有数据（需求 3.1），不发请求。
- 提交详情、单文件 diff 均为独立懒查询（`enabled` 受选中态控制），与现有 diffQuery 模式
  一致。

### 恢复指令直发（2026-07-30 与用户确认，替代最初的"预填输入框待确认"方案）

点击「恢复到这个版本」→ 作为独立消息直接发送到当前项目会话：

```ts
getSocket().send(restoreSession.id,
  `请把项目恢复到版本 ${shortSha}（${subject}）的状态。如果当前有未提交的改动，恢复完成后这些改动必须仍以未提交的状态保留在工作区里；如果无法保证（比如和恢复内容有冲突），先询问我该怎么处理，再继续操作。`,
  "executing")
```

不经过共享输入框，用户未发送的草稿不受影响。发送前检查 `isStreaming`，智能体运行中时
提示稍后再试。一键直发可接受的原因：恢复由智能体执行且指令要求保留未提交改动、冲突先
询问；git 历史本身可再恢复回去。无活跃会话时按钮禁用并提示"请先打开一个对话"。

### 老版布局清理（需求 7）

删除 `AgentBoardProjectPage` 中非 `isCanonicalProjectRoute` 的整个渲染分支、`TABS`
数组、`getProjectTabPath`；老 `/agent-board/:id/...` 路由在 `App.tsx` 改为 `<Redirect>`
到 `/p/:id/...` 对应路径。

## 新增依赖

- `@tanstack/react-virtual`（与已用的 TanStack Query 同族，~3KB gzip）。仅此一个；
  不引入 gitgraph 类图形库。

## 测试策略

- 后端：pytest 覆盖 log 分页/排除 refs、numstat 解析（含 binary、rename）、diff 截断闸、
  sha 校验拒绝非法输入。
- 前端：lane 算法纯函数单测（直线、merge、分页续算三个用例）；`pnpm typecheck` + lint。
- 手工：用本仓库（数千 commit）验证滚动流畅性与分页；构造 >200KB diff 验证截断提示。

## 安全考虑

- 所有端点复用现有项目归属鉴权（`get_current_user_id` + 项目归属校验）。
- `sha`/`path` 严格校验并以 `--` 分隔传给 git，杜绝参数注入；path 沿用现有项目内路径
  解析约束。
- 无写操作接口；恢复完全经由会话指令，落在既有会话权限与审批边界内。
