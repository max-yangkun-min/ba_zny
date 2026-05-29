# 设计审查记录

## 问题 1：`blade ui` 依赖 Bash stdout 修复，当前链路不可用

**证据：**
- `host/src/blade_agent/host/tool_host/bash.py:215`-`230` 将命令 stdout 放入外层 JSON 的 `output` 字段。
- `host/src/blade_agent/host/_tool_ui_meta.py:33`-`39` 只扫描 top-level / `.result` / `.data`，不会扫描 `.output`。
- `host/src/blade_agent/host/orchestrator/chat_history.py:56` 与 `host/src/blade_agent/host/projections/builder.py:295` 都调用同一个提取函数，因此历史与流式通道都会受影响。

**建议：**
等同事的 Bash stdout 修复合入后再落地 `blade ui`，或把本 PR 明确拆成两段：先加 CLI 与提示词但不承诺可用，再在 Bash 修复 PR 中补端到端验证。

## 问题 2：提示词全文中的模板清单属于实质文案改动，需要人类确认

**证据：**
- `docs/specs/260529-vibe-coding-v2-revamp/design.md` 第三节给出了完整 `AGENTS.md.j2` 目标全文。
- 其中新增“工作区初始是空的”、模板选择表格、`blade ui` 用法、交付前验证等指令，会改变智能体执行策略。

**建议：**
人类确认第三节全文后再改 `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/AGENTS.md.j2`。本次审查未直接修改该提示词目标全文。

## 问题 3：模板动态扫描可能偏重，但可接受

**证据：**
- `host/src/blade_agent/host/solutions/model.py:43`-`56` 的 `Solution` 已有 `source_dir`，`BizRole` 已有 `setup_dir`。
- `host/src/blade_agent/host/orchestrator/prompt.py:116`-`144` 在构建 `SolutionRenderContext` 时能拿到 `solution` 与 `role`。
- V2 当前只有两套模板，硬写提示词更简单；但 `roles/default/_templates` 是符号链接到 `coding_templates/`，后续新增模板时动态扫描能避免重复维护。

**建议：**
若短期只维护两套模板，提示词硬写即可；若希望 `coding_templates/*/template.yaml` 成为长期扩展契约，保留动态扫描。建议由产品/工程负责人确认扩展频率。

## 问题 4：`.code_templates/` 不会出现在前端文件树，但可能进入发布快照

**证据：**
- 前端文件树后端路由会隐藏点开头目录：`server/src/blade_agent/server/routes/sessions.py:700`-`702` 调用 `_should_hide_workspace_entry()`，后者在 `server/src/blade_agent/server/routes/sessions_helpers.py:217`-`219` 隐藏 `.` 开头名称。
- V2 发布快照 `server/src/blade_agent/services/app_publish.py:27`-`37` 的强制排除列表不包含 `.code_templates`，`snapshot_workspace()` 在 `server/src/blade_agent/services/app_publish.py:161`-`185` 会按 manifest include/exclude 复制。

**建议：**
在 `blade-app.yaml` 示例或发布文档里提醒排除 `.code_templates/**`，或把 `.code_templates` 加入发布强制排除。否则用户不写 `include/exclude` 时，模板目录会随应用一起发布。

## 问题 5：`BLADE_PUBLIC_HOST=host.docker.internal` 的回环设计可行，但依赖 Docker extra_hosts

**证据：**
- `host/src/blade_agent/host/sandbox/docker_utils.py:12` 定义 `HOST_GATEWAY_ALIAS = "host.docker.internal"`。
- `host/src/blade_agent/host/sandbox/container_spec.py:57`-`62` 为沙盒容器设置 `extra_hosts={HOST_GATEWAY_ALIAS: "host-gateway"}`。
- Vibe Coding V2 创建会话时会分配宿主端口映射：`server/src/blade_agent/server/routes/sessions.py:284`-`302`。

**建议：**
本地 Docker 场景默认用 `host.docker.internal:<宿主端口>` 是合理的；仍需保留 `BLADE_PUBLIC_HOST` env 覆盖，以支持远程部署或反向代理域名。

## 问题 6：`blade ui --html` 不注入 Tailwind 是合理边界

**证据：**
- 设计里把 `blade ui` 定位为纯本地 UI 控制命令；`--html` 只是把已有 HTML 文件作为 `resourceHTML` 输出。
- Tailwind 注入更接近 `RenderHtml` 这类“生成卡片”能力，不是“打开已有资源”的 CLI 能力。

**建议：**
保留不注入 Tailwind 的设计。若后续需要美化卡片，应优先继续使用已有 `RenderHtml` 工具或新增显式 `--inject-tailwind`，不要默认改写用户 HTML。

## 硬审记录（实现后）

### 问题 1：`blade ui --html` 可读取工作区外文件

**证据：**
- `cli/internal/cmd/ui.go` 原实现只做 `os.Stat`、大小上限和 `os.ReadFile`，未限制路径范围。
- 这与设计第六节“`--html` 读取本地文件，限制工作区内 + 200KB 上限”不一致。

**处理：**
- 已修复：`readUIHTML()` 先解析当前工作区根目录（优先向上找到 `.agent`，否则用当前目录），再用 `EvalSymlinks` 校验目标文件必须位于工作区内，防止绝对路径或符号链接越界。
- 已补测试：`TestUiRejectsHTMLOutsideWorkspace`。

### 问题 2：`blade ui --url` 未校验完整 URL

**证据：**
- `cli/internal/cmd/ui.go` 原实现只 `TrimSpace` 后写入 `resourceUri`，`localhost:5000`、`foo` 等坏地址也会进入右侧预览。
- 需求 5 和设计第四节要求 `--url` 接完整 URL，智能体应直接使用端口表中的用户访问地址。

**处理：**
- 已修复：新增 `normalizeUIURL()`，要求 `http/https` 且包含 host。
- 已补测试：`TestUiRejectsIncompleteURL`。

### 问题 3：access host 刷新只依赖 `session:subscribe`，首轮消息可能拿不到地址

**证据：**
- `server/src/blade_agent/server/socketio_handlers.py` 原实现只在 `session:subscribe` 后写入 `SessionAccessHostStore`。
- `web/apps/web/src/pages/HomePage.tsx` 创建会话后会立即 `getSocket().send(...)`，路由订阅事件可能晚于首轮 `chat:send`，导致首轮 `build_prompt` 的端口表 `access_url` 为空。

**处理：**
- 已修复：抽出 `_refresh_session_access_host()`，在 `session:subscribe` 和 `chat:send` 通过 owner 校验后都刷新运行时 access host。

### 通过项：D-01 ~ D-07 实现核对

**证据：**
- D-01：`init/run.sh` 将 `_templates/*` 复制到 `$WORKSPACE_DIR/.code_templates/<name>/`；工作区根不再自动铺模板；electron 模板已删除。
- D-02：`coding_templates/basic-app/frontend/vite.config.ts` 已统一前端 5000、后端 proxy 5001。
- D-03：`session_access.py` 覆盖 `X-Forwarded-Host` 多值取首个、`Host`/`Origin` 回退、proto 提取、IPv6 包裹；access host 仅写运行时 store，不持久化、不用于鉴权。
- D-04/D-05：`blade ui` 输出 `_meta.ui` JSON，现有 `extract_tool_ui_payload` 测试覆盖 CLI JSON 可被提取；未新增 Socket.IO/REST 链路。
- D-06：`HomePage.tsx` 的应用开发入口已切到 `solution_id: "vibe-coding-v2"`，V1 代码未删除。
- D-07：`AGENTS.md.j2` 已按设计更新；本次硬审未修改提示词文案。

**处理：**
- 未发现需要继续修复的 D-01 ~ D-07 覆盖缺口。

### 存疑项：access host 缺失时端口表为空地址

**证据：**
- `ChatOrchestrator._build_access_url()` 在 resolver 缺失或 host 无效时返回空字符串，提示词表格会出现空白访问地址。
- 这不是坏 URL，不会误导智能体打开 `host.docker.internal` 或畸形地址；但如果部署层没有透传 `Host`/`Origin`/`X-Forwarded-Host`，智能体将无法从提示词获得用户访问地址。

**处理：**
- 本轮未改。当前降级符合“不渲染坏 URL”的底线；后续若要提升体验，可在部署侧保证握手 header，或另行设计明确的非 URL 占位文案。

### 验证

**证据：**
- `cd cli && make test` 通过。
- `uv run pytest tests/test_session_access_host.py tests/test_orchestrator_prompt.py tests/test_tool_ui_meta.py tests/test_app_publish_service.py tests/test_user_env_injection.py` 通过。

**处理：**
- 审查修复已完成，未运行全量前端 lint/typecheck。
