# 需求文档 —— `blade elite-design` 命令与专业设计原型面板

## 简介

给 `blade` CLI 增加一个 `elite-design` 子命令族，让智能体在 **blade-agent 自带的 `/chat` 或软件工厂 chat** 里，能一条命令把用户需求变成"会自己演示的产品原型"（沿用参考项目 `/Users/wangcongwu/workspace/python/product_design` 的 designer 角色 + spec-builder 技能与 Studio 播放器），并把原型推到右侧一个**专属的「专业设计」面板**里查看。

三个子命令：

- `elite-design create` —— 用内置的 elite-design solution 建一条 BA 会话并发出首条需求，返回 session_id。
- `elite-design send <session_id> <prompt>` —— 向已建会话继续发消息（必须带 session_id）。
- `elite-design show <session_id>` —— 把该会话生成的原型推到右侧「专业设计」面板。

产品定位对齐 CLAUDE.md：目标用户是非技术业务人员，命名与文案用业务语言；正式运行路径不得强依赖公网（Studio 与原型可离线运行）。

## 范围声明（本 spec 不做什么）

- **不做第三方 SDK（`web/packages/agent-react`）的专属面板路由。** `_meta.ui` → 专属 tab 的分发只活在 `apps/web` 的 event-bridge，本 spec 只覆盖 blade-agent 自带的 `/chat` 与软件工厂 chat（都走 `apps/web`）。第三方 SDK 接入方最多在通用「预览」tab 看到原型 iframe，属可接受降级。
- **不做原型生成质量本身的调优**（角色/技能提示词的打磨沿用 product_design 现状，后续单独迭代）。
- **不迁移 product_design 的内置离线案例**（smart-wms 等）到 blade-agent。
- **不改动 SDK↔Server 的任何版本校验**（CLAUDE.md 硬约束）。

## 需求

### 需求 1 - elite-design 会话创建（`create`）

**用户故事：** 作为在 chat 里的智能体，我想用一条命令建立一条"产品设计"会话并发出用户需求，以便无需手工拼 solution/skill 上传参数。

#### 验收标准

1. 当执行 `blade elite-design create <prompt>` 时，CLI 应使用**内置 elite-design solution**（designer 角色 + spec-builder 技能）创建会话，无需 `--solution`/`--skill` 参数。
2. 当会话创建成功时，CLI 应把 `<prompt>` 作为首条消息发送并等待本轮结束（与 `blade chat run` 的等待/detach/timeout 行为一致）。
3. 当创建成功时，CLI 应在输出中包含 `session_id`，且 `--json` / `--jq` 能取到该字段。
4. 如果内置 solution 未注册或不可用，那么 CLI 应以明确错误退出（退出码沿用 `client.Error` 映射），而不是静默降级到无 solution 的普通会话。
5. 当省略 `<prompt>` 时，CLI 应支持"只建会话不发消息"（返回 session_id 供后续 `send`），或明确要求 prompt——二选一由 design 敲定并在 `--help` 写清。

### 需求 2 - 继续对话（`send`）

**用户故事：** 作为智能体，我想向已建的 elite-design 会话继续发消息迭代原型，以便多轮细化。

#### 验收标准

1. 当执行 `blade elite-design send <session_id> <prompt>` 时，CLI 应向该会话发送消息并等待本轮结束（等价 `blade chat send`）。
2. 如果缺少 `session_id` 或 `prompt`，那么 CLI 应以输入错误（退出码 2）退出。
3. 如果该会话正在运行（status=running），那么 CLI 应报错提示已有运行中的一轮（与 `chat send` 一致）。
4. 如果 `session_id` 不存在或无权访问，那么 CLI 应返回后端给出的鉴权/未找到错误。

### 需求 3 - 推送原型到「专业设计」面板（`show`）

**用户故事：** 作为智能体，我想把生成好的原型一键推到 chat 右侧，以便用户立刻看到可演示的原型。

#### 验收标准

1. 当执行 `blade elite-design show <session_id>` 时，CLI 应向 stdout 输出一段带 `_meta.ui`（`target: preview` + 指向集成版 Studio 的 `resourceUri`，其中含该 session_id）的 JSON。
2. 当该命令作为 Bash/命令工具在 `/chat` 或软件工厂 chat 中执行时，前端应在右侧**专属的「专业设计」面板**中以 iframe 渲染该原型，并按 `rightPanelAutoJump` 规则自动跳转/标未读——而不是落进与文件预览共用的通用「预览」列表。
3. 当被推送的会话尚未产出 `product-spec/spec.json` 时，「专业设计」面板应显示可理解的空态（例如"原型尚未生成"），而不是空白 iframe 或报错。
4. 当对同一 session 多次 `show` 时，面板应按 session_id 去重/原地刷新，不重复堆叠。
5. 当在软件工厂 chat 中 `show` 时，面板出现与聚焦的行为，应与现有 `vibe-preview`（应用预览）面板的出现/聚焦机制保持一致的实现路径（复用 event-bridge 特判 + RightPanel 页签），不新增独立信令通道。

### 需求 4 - Studio 集成进 blade-agent 前端并分配 URL

**用户故事：** 作为平台，我想把 product_design 的 Studio 播放器集成进 `apps/web` 并给它一个可访问 URL，以便离线部署也能查看原型、且右侧面板可 iframe 它。

#### 验收标准

1. 当访问 `GET /elite-design/:sessionId`（前端路由，具体路径由 design 定）时，应渲染集成版 Studio，并从该 BA 会话工作区读取 `product-spec/spec.json` 与 `screens/*.html` 播放原型。
2. 当读取会话文件时，前端应走 `BladeClient`（带 bearer token），不得用裸 `fetch`（CLAUDE.md 硬约束）。
3. 当处于离线断网部署时，Studio 的运行路径不得强依赖外部 CDN/公网资源（字体、Tailwind 等用本地副本）。
4. 当该 URL 被右侧面板以 iframe 嵌入时，应在明暗主题下均可用，并随宿主主题切换。

### 需求 5 - 内置 elite-design solution

**用户故事：** 作为平台，我想把 designer 角色 + spec-builder 技能作为 blade-agent 内置 solution，以便 `create` 只引 `solution_id`、无需 vendor 一份到 CLI。

#### 验收标准

1. 当服务端启动扫描 `host/.../solutions/builtin/` 时，应加载一个 elite-design solution（含 `solution.yaml` + designer 角色 + spec-builder 技能）。
2. 当 `elite-design create` 建会话时，应能通过该 solution 的 id 被服务端解析，会话历史的 `solution_identity_json`/`biz_role_id` 应带上该 solution 指纹（供前端判定"这是一条专业设计会话"）。
3. 当该 solution 与 app-dev 内已有的 `product-design` SKILL 并存时，两者的定位应在 design 中收敛说明，避免重复或冲突（不得出现两套自相矛盾的同名技能，CLAUDE.md）。
4. 内置 SKILL.md 必须控制在 Read 的 20000 字符阈值内（CLAUDE.md 尖锐边界）。

### 需求 6 - 覆盖面与一致性

**用户故事：** 作为维护者，我想确保新命令与面板不制造"改一个入口漏另一个"的缺陷。

#### 验收标准

1. 当在 `/chat` 与软件工厂 chat 两处执行 `show` 时，右侧面板行为应一致（同一 event-bridge/RightPanel 实现）。
2. 当以流式（WebSocket）与历史加载（REST）两条通道回放含 `show` 输出的会话时，`_meta.ui` 的抽取与面板渲染结果应一致（CLAUDE.md：流式与历史必须同结果）。
3. CLI 侧新增命令应有 Go 单元测试；solution 加载应有 Python 测试；前端面板出现/去重逻辑应有测试。
