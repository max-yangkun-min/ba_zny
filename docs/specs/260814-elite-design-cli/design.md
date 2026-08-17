# 技术设计 —— `blade elite-design` 与专业设计原型面板

## 架构概览

四个改动面，串成一条链：

```mermaid
flowchart LR
  subgraph CLI[Go CLI · builtin/clis/blade-cli]
    A[elite-design create] -->|复用 chat run 逻辑<br/>solution_id=elite-design| S1
    B[elite-design send] -->|复用 chat send| S1
    C[elite-design show] -->|stdout JSON + _meta.ui<br/>resourceUri=/elite-design/:sid| OUT
  end
  subgraph Server[FastAPI + host]
    S1[POST /api/sessions<br/>解析内置 solution] --> DB[(会话 + workspace)]
    SOL[builtin/elite-design solution<br/>designer 角色 + spec-builder 技能] -.注册.-> S1
    OUT -->|命令工具结果| META[_tool_ui_meta 抽取 _meta.ui]
  end
  subgraph Web[apps/web]
    META --> EB[event-bridge 特判<br/>照抄 isAppDevApplicationPreview]
    EB --> TAB[RightPanel「专业设计」专属 tab]
    TAB --> STU[集成版 Studio 路由 /elite-design/:sid]
    STU -->|BladeClient 读 product-spec/spec.json| DB
  end
```

## 1. CLI：`elite-design` 子命令族

**位置**：`builtin/clis/blade-cli/internal/cmd/elite_design.go`（+ `elite_design_test.go`），在 `root.go` 的 `NewRoot()` 里 `root.AddCommand(newEliteDesignCmd())`。

**复用现有 chat 基建**，不重写会话/socket 逻辑：

- `create`：等价于 `chat run` 的内部实现，但把 solution 来源固定为**内置 solution_id**（见第 3 节），即 `request["solution_id"] = eliteDesignSolutionID`，不走 `--solution` 本地上传。落点直接调用 `chat.go` 里已有的 `runChatTurn(...)`。
  - 抽取 `chat.go` 中建会话 + 首轮的公共部分为可复用函数，避免复制粘贴（`create` 与 `chat run` 共用）。
- `send`：直接等价 `chat send <session_id> <prompt>`——参数校验（session_id/prompt 非空）、running 冲突检查、`runChatTurn` 全部复用。
- `show`：**不连 socket**，只做一次轻量组装并打印 JSON 到 stdout：

```json
{
  "session_id": "<sid>",
  "url": "/elite-design/<sid>",
  "_meta": { "ui": { "target": "preview", "resourceUri": "/elite-design/<sid>", "title": "专业设计原型" } }
}
```

  - `resourceUri` 用**站内相对/同源路径**（前端 `ResourceIframe` 用 `injectBaseTag` 以 `window.location.origin` 兜底），天然适配离线部署与换机访问，不硬编码 `localhost`。
  - `show` 不校验 spec 是否已生成（那是前端空态职责），但若 `session_id` 明显非法可本地报输入错误。

**flags**：沿用 root 的 `--json/--jq/--api-url/--api-token`；`create`/`send` 沿用 `--model/--mode/--detach/--timeout/--file`。

## 2. `show` → 专属面板：照抄 `vibe-preview` 先例

现有链路（已验证）：命令工具 stdout → `_tool_ui_meta.extract_tool_ui_payload` 扫描 `.output` 里的 `_meta.ui` → 投影为 `tool_ui` block → `apps/web` `event-bridge.ts` 消费。

`event-bridge.ts`（约 1316–1345 行）已有 `isAppDevApplicationPreview(ui, isAppDevSession)` 分支：命中则路由到 `vibe-preview` 专属 tab（`setActiveRightTab("vibe-preview")` + 自动跳转/未读），**而不是** `pushArtifact` 进通用预览列表。

**elite-design 复刻这一分支**：

- 判定函数 `isEliteDesignPreview(ui)`：识别 `ui.resourceUri` 形如 `/elite-design/<sid>`（或 `ui.title === "专业设计原型"` 的显式标记——具体判据 design 时二选一，优先用 URL 前缀，标题可被改）。
- 命中时：`setActiveRightTab("elite-design")`（新增 `ActiveRightTab` 枚举值）+ autoJump/未读，`continue`（不进 `pushArtifact`）。
- 去重：沿用现有 `previewArtifactsByToolCall` 的 signature 机制按 session_id 去重（需求 3.4）。

## 3. 内置 elite-design solution

**位置**：`host/src/blade_agent/host/solutions/builtin/elite-design/`，结构对齐 `app-dev`：

```
builtin/elite-design/
  solution.yaml                     # id: elite-design, roles: [elite-design-designer]
  roles/elite-design-designer/
    role.yaml
    AGENTS.md.j2                    # 由 product_design 的 designer/AGENTS.md.j2 迁移
  skills/spec-builder/
    SKILL.md                        # 由 product_design 的 spec-builder/SKILL.md 迁移（≤20000 字符）
    validate_spec.py
```

- 自动扫描：`registry.scan_builtin()` 遍历 `builtin/` 下每个含 `solution.yaml` 的目录即注册，无需改注册代码。是否加入 `REQUIRED_BUILTIN_SOLUTION_IDS`：**加**（缺它 `create` 必挂，宁可启动即报错）。
- solution id 命名：`elite-design`（与命令名一致，避免与 app-dev 内 `product-design` SKILL 混淆）。
- **与 app-dev 的 `product-design` SKILL 收敛**：app-dev 下已有 `skills/product-design/SKILL.md`，是 app-dev 角色顺带的能力；elite-design 是独立 solution/角色，面向"纯原型演示"。design 评审需确认：二者定位不同、不共享同一份 SKILL；若内容高度重叠，抽为共享技能被两处引用，而非各写一份（CLAUDE.md）。
- SKILL.md 迁移时按**字符数**复核 20000 阈值（含行号前缀），中文更省字符。

## 4. Studio 集成进 `apps/web` 并分配 URL

**目标**：把 product_design 的 `src/spec`、`src/render`、`src/player`、`src/views`、`src/export` 迁入 `apps/web`（建议 `web/apps/web/src/components/elite-design/` 或 `src/pages/EliteDesignPage.tsx` + 支撑目录），提供路由 `/elite-design/:sessionId`。

- **数据来源**：从 BA 会话工作区读 `product-spec/spec.json` 与 `screens/*.html`。**必须走 `BladeClient`**（`@/agent` 的 `apiFetch`/`apiFetchText`），不得裸 `fetch`（CLAUDE.md）。product_design 原本用自建 `BladeClient` 实例 + IndexedDB 缓存；集成后复用 `apps/web` 既有的 `@/agent` 客户端，**删掉 product_design 自带的 token/baseUrl/IndexedDB 会话列表那套**（apps/web 已有会话与鉴权体系）。
- **离线**：字体/Tailwind 用 `apps/web/public/` 下的本地副本（CLAUDE.md）；product_design 的导出运行时是纯前端，符合离线要求。
- **iframe vs 直接组件**（待确认）：右侧面板既可 iframe `/elite-design/:sid`，也可直接挂载 Studio 组件。iframe 更隔离、URL 可独立分享（贴合"分它一个 url"）；直接组件省一层。**推荐 iframe**：与 `ResourceIframe`/`vibe-preview` 既有模式一致，且 `show` 的 `_meta.ui` 天然是 URL 形态。
- 路由需在 `App.tsx` 注册；确认是否需要鉴权包裹（应需要，与其它会话页一致）。

## 5. 数据与接口

- **不新增 REST/Socket 接口**。`create`/`send` 复用 `POST /api/sessions` + `chat:send`；`show` 无后端调用；Studio 复用现有 `GET /api/sessions/:id/files/...`（或 `/serve`）读工作区文件。
- **不新增环境变量**（CLAUDE.md：优先只升级镜像即生效）。
- **不新增版本校验**（CLAUDE.md 硬约束）。

## 覆盖面自查（coverage-scan 结论）

**谁调用**
- CLI 两个 runtime：daemon 原生智能体 与 沙盒内 CLI 都会有 `elite-design` 子命令——命令注册在 `NewRoot()`，两者共用同一二进制，天然覆盖；但 daemon 原生路径是否也会用到 `show` 需在实现时确认其 stdout 是否同样过 `_tool_ui_meta`。
- `create`/`send` 走 REST+Socket 两条路径，复用 `chat.go` 已验证逻辑。

**谁消费**
- `_meta.ui` 抽取被 `projections/builder.py`（历史）与 `orchestrator/chat_history.py`（流式）两处调用——**流式与历史两通道都要验证** `show` 输出渲染一致（需求 6.2）。
- 前端聊天 UI 两份平行实现：`apps/web` 与 `agent-react`。本 spec **只做 apps/web**；agent-react 无 event-bridge ui 路由，明确降级（范围声明）。
- `apps/web/src/agent/` 被 browser-extension 以 `#blade-agent-ui` 别名编译，**只映射 `src/agent/`**：新增的 elite-design 面板判定若放进 `src/agent/`，不得反向 import `@/components`/`@/pages`；Studio 组件本体建议放 `src/components/` 或 `src/pages/`（不在 `agent/` 树内），只有 event-bridge 里的 `isEliteDesignPreview` 判定放 `src/agent/`。

**输入形态**
- `show` 的 session：可能 spec 已生成 / 未生成 / 生成中 / 会话不存在——对应"渲染原型 / 空态 / 空态 / iframe 内 401→登录"，逐一明确（需求 3.3）。
- 同 session 多次 show：去重（需求 3.4）。

**时序**
- 停止/取消：`show` 无长连接，无需处理；`create`/`send` 沿用 `chat` 的 ctx/超时/中断分类。
- 组件卸载 / 会话切换：Studio 面板切走再切回应重新拉 spec；iframe 方案由浏览器管理生命周期。
- 加载态竞态：spec 拉取中 vs 面板已切走——用 activeSessionId 校验（参考 `ResourceIframe` 里 activeSessionId 用法）。

## 待确认决策

1. Studio 嵌入形态：**iframe 路由**（推荐）vs 直接挂载组件。
2. `create` 是否允许省略 prompt（只建会话）。
3. 内置 solution id 定为 `elite-design`；与 app-dev 的 `product-design` SKILL 的收敛方式（并存/抽共享/替换）。
4. `isEliteDesignPreview` 判据：URL 前缀 `/elite-design/`（推荐）vs 显式 title 标记。

## 测试策略

- **CLI**：`elite_design_test.go`——`create` 组装的请求体带 `solution_id`；`send` 参数校验与 running 冲突；`show` 输出的 JSON 结构与 `_meta.ui` 字段。用现有 `chat_test.go` 的 fake server 模式。
- **host**：内置 elite-design solution 能被 `scan_builtin` 加载、id 可解析；SKILL.md 字符数 ≤20000（可加断言）。
- **前端**：`isEliteDesignPreview` 判定、面板出现/聚焦/去重（参考 `right-panel-tab.test.ts`）；Studio 空态渲染。
- **一致性**：流式 vs 历史两通道回放 `show` 输出，`_meta.ui` 渲染结果一致。

## 安全考虑

- iframe `sandbox`：Studio 同源，沿用 `ResourceIframe` 对 `resourceUri` 用 `allow-scripts allow-same-origin`。
- 鉴权：Studio 读会话文件走 `BladeClient` bearer token，不靠 cookie（CLAUDE.md：token 用户与 cookie 用户不一致会 403/404）。
- 跨用户隔离：`show` 只携带 session_id，实际文件读取由后端按登录用户鉴权，CLI 不放宽任何隔离。
