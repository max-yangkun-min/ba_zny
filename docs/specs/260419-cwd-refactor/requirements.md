# CWD 处理优化 - 需求文档

## 简介

Blade Agent 同时支持本地执行和 Docker 沙盒，CWD 语义差异 + 路径处理散落 6 层，导致 3 个 bug、1 个未明示约定、且新增工具（PDF/docx Read）曾绕过沙盒边界。

本次变更拆为 **3 个 PR**：
- **PR1（本次）**：Session 新目录布局 + 跨 session 隔离修复 + fork prompt 修复。
- **PR2（后续）**：BgBash 沙盒化。
- **PR3（后续）**：路径处理 facade + AST CI 防护 + `<workspace-info>` 约定。

本文档仅覆盖 **PR1**。

## 目录布局

```
workspace/<session_id>/
  ├── workspace/          ← user_workspace（CWD、沙盒 /workspace 挂载点）
  │   ├── (用户业务文件)
  │   └── .agent/         ← agent 与 skill 可见元数据
  │       ├── skills/     ← skill 副本 + skill 状态
  │       └── artifacts/  ← 压缩上下文产生的工具结果文件
  └── .blade/             ← host-only（物理在 user_workspace 外）
      ├── history/        ← HistoryStore JSONL
      ├── forks/          ← fork 映射
      └── trace/          ← 诊断日志
```

**关键设计**：
- `.agent/` **内置于 `user_workspace/`**：沙盒挂载 `user_workspace` 时自动包含，无需额外 Docker volume
- `.blade/` 在 `user_workspace` 外：物理隔离，沙盒无法挂到；非沙盒由边界校验阻止
- 边界规则单一：**路径必须 realpath 落在 `user_workspace` 内**

## 关键决策

- **D-01**：三层物理布局如上。`.agent/` 作为 `user_workspace/` 子目录。
- **D-02**：Docker 单卷挂载：`<session>/workspace → /workspace`。`.agent/` 随挂载自动出现在 `/workspace/.agent`；`.blade/` 不在挂载范围内，容器看不见。
- **D-03**：工具（Read/Write/Bash cwd）边界 = **realpath 必须在 `user_workspace` 内**。
- **D-04**：非沙盒 `ToolCallContext.cwd = user_workspace`；沙盒展示 `/workspace`。
- **D-05**：压缩 artifacts 落 `.agent/artifacts/`，agent 通过 Read 可达（在 user_workspace 内）。
- **D-06**：host-only 子系统（HistoryStore、fork 映射、trace）落 `.blade/`，位于 user_workspace 外。
- **D-07**：Skill 副本与状态落 `.agent/skills/`；skill 进程 CWD = user_workspace。
- **D-08**：旧布局懒检测——列表标 legacy；resume/发消息 raise `LegacySessionLayoutError`；启动不 fail。
- **D-09**：修 B-2（Fork prompt 缺 `<workspace-info>`）。
- **D-10**：修 B-3（文档 Read 越权）——`_resolve_document_path` 合并到 `_resolve_path`，边界统一。
- **D-11**：Server 文件 API 对齐同一边界（在 user_workspace 内）。
- **D-12**：不做数据迁移。

## 需求

### 需求 1 - SessionManager 接口

#### 验收标准
1. 暴露方法：`session_root(id)`、`user_workspace(id)`、`agent_meta_dir(id)`（= user_workspace/.agent）、`blade_meta_dir(id)`、`skill_root(id)`、`artifacts_dir(id)`、`history_dir(id)`。
2. `create_session(id)` 创建 `workspace/`、`workspace/.agent/skills/`、`workspace/.agent/artifacts/`、`.blade/history/` 等必要目录。
3. `is_legacy_layout(id)`：必需子目录缺失即 legacy。
4. SessionIndex 列表结果附 `legacy: bool`。
5. resume / 发消息入口 raise `LegacySessionLayoutError`。

### 需求 2 - 单一边界校验

#### 验收标准
1. File `_resolve_path`：realpath 必须在 `user_workspace` 内，否则 raise。
2. Bash `_resolve_cwd`：同上。
3. 文档 Read 与普通 Read 共用 `_resolve_path`（删除 `_resolve_document_path`）。
4. 使用 `os.path.realpath` 展开 symlink，防绕过。

### 需求 3 - 沙盒单卷挂载

#### 验收标准
1. Docker 挂载：`<session>/workspace → /workspace`（单卷）。
2. 容器内 `ls /workspace/.agent` 可见；`ls /workspace/.blade` not found。
3. 容器内 `pwd` = `/workspace`。
4. 非沙盒 `ToolCallContext.cwd = user_workspace`。

### 需求 4 - Host-only 子系统迁移

#### 验收标准
1. HistoryStore JSONL → `<session>/.blade/history/`。
2. Fork 映射（若落文件）→ `<session>/.blade/forks/`。
3. 诊断日志（若有）→ `<session>/.blade/trace/`。
4. 压缩 artifacts → `<session>/workspace/.agent/artifacts/`。
5. Skill 副本 + 状态 → `<session>/workspace/.agent/skills/`。

### 需求 5 - Skill 注入与执行

#### 验收标准
1. `SkillToolProvider` 定位 session skill 根通过 `SessionManager.skill_root(id)`，不再依赖 `runtime.workspace_root`。
2. Skill 进程 CWD = `user_workspace`。
3. Skill 进程注入 `SESSION_DIR = user_workspace`；新增 `SKILL_STATE_DIR = .agent/skills/<name>`。
4. Skill 引用文档可通过 Read 工具访问（位于 `.agent/skills/<name>/`，在 user_workspace 内）。

### 需求 6 - 压缩 artifacts 可读

#### 验收标准
1. 压缩 artifacts 落 `.agent/artifacts/<turn>/<tool_call_id>.*`。
2. Agent 通过 Read 按压缩 summary 中引用的路径可读取。
3. 沙盒下展示路径为 `/workspace/.agent/artifacts/...`。

### 需求 7 - 跨 Session 隔离

#### 验收标准
1. Session A 无法通过任何 Read 变体读 Session B 的文件。
2. 无 session 可通过工具访问 `.blade/`。
3. 黑盒测试覆盖：文本、PDF、docx 跨 session；`.blade/` 访问。

### 需求 8 - Fork 子 agent prompt（B-2）

#### 验收标准
1. Fork 子 agent system prompt 含 `<workspace-info>`，与父 agent 一致。
2. CWD 展示与子 `ToolCallContext.cwd` 指向同一位置。

### 需求 9 - Server 文件 API 对齐

#### 验收标准
1. ls/files/upload/download-dir/rename/copy/delete 全部以 "realpath 在 user_workspace 内" 为边界。
2. 访问 `.blade/` 或越界：403/404，不泄漏宿主路径。
3. 允许访问 `workspace/` 与 `workspace/.agent/`。

## 不在 PR1 范围

- BgBash 沙盒化（PR2）
- `host/paths.py` 路径 facade（PR3）
- AST CI（PR3）
- `<workspace-info>` 绝对路径约定（PR3）
- 旧 session 自动迁移（D-12）
