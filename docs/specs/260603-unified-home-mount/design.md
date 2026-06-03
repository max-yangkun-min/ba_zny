# 设计文档：统一用户 home 挂载

## 架构概览

```
宿主机                              容器内
/opt/box/files/users/{os_uid}/  →  /home  ($HOME, bind mount rw)
                                   ├── 文档/
                                   ├── 图片/
                                   ├── 项目/
                                   ├── 数据集/
                                   └── .blade/          (agent 内部状态，隐藏)
                                       ├── AGENTS.md    (启动时从镜像层复制)
                                       ├── sessions/
                                       │   └── {session_id}/  (非云电脑模式 working_dir)
                                       └── cache/       (pip/npm 等缓存可选迁移)
```

**云电脑模式**: `working_dir = /home`，agent 直接在用户文件根目录工作
**非云电脑模式**: `working_dir = /home/.blade/sessions/{session_id}`，隔离在隐藏目录

## 变更清单

### 1. 容器路径常量（D-01）

| 文件 | 变更 |
|------|------|
| `host/sandbox/container_spec.py` | `WORKSPACE_MOUNT_PATH` → 改为 `/home`；`CONTAINER_AGENT_HOME` → `/home` |
| `host/sandbox/docker.py` | `CONTAINER_HOME` 常量删除；`BAKED_AGENTS_MD_PATH` → `/home/.blade/AGENTS.md` |
| `host/paths.py` | `_SANDBOX_ROOT` → `/home` |
| `host/tool_host/_path_resolution.py` | `_SANDBOX_WORKSPACE_PREFIX` → `/home` |

### 2. 挂载逻辑重构（D-01, D-02）

**`host/sandbox/docker.py` _create_container 方法:**

当前:
- bind mount `workspace_dir` → `/workspace`
- persistent 模式额外挂 named volume `blade-home-{uid}` → `/root`

改为:
- bind mount 用户文件目录 → `/home`（来源：`/opt/box/files/users/{os_uid}/`）
- 去掉 named volume
- `working_dir` 根据模式选择 `/home` 或 `/home/.blade/sessions/{session_id}`

用户文件目录的 host 路径计算:
- 需要新参数 `user_files_root: Path`（用户文件存储根，默认 `/opt/box/files/users`）
- 需要 blade-os 的整数 user_id（通过 `BladeOsClient` 获取）
- 最终路径 = `{user_files_root}/{os_user_id}/`

### 3. blade-os user_id 解析（D-04）

扩展 `BladeOsClient`（已有，在 `server/services/blade_os_client.py`）：

```python
async def resolve_user_id(self, oauth_sub: str) -> int | None:
    """通过 oauth sub 查询 blade-os 内部 user_id。"""
    result = await self._request("GET", f"/api/v1/internal/resolve-user?sub={oauth_sub}")
    if result.ok and result.data:
        return result.data.get("user_id")
    return None
```

**blade-os 侧需要新增此 API**（外部依赖，本项目假设它存在）。

### 4. baked AGENTS.md 启动复制（D-03）

在 `DockerSandboxProvider.__init__` 或首次 `_create_container` 后，执行:

```
docker exec {container} sh -c '
  mkdir -p /home/.blade &&
  cp /root/.blade/AGENTS.md /home/.blade/AGENTS.md 2>/dev/null || true
'
```

镜像内 `/root/.blade/AGENTS.md` 保持不变（不改 Dockerfile），只是容器启动后复制到 bind mount 的 `/home/.blade/`。

### 5. workspace 管理简化（D-02）

**`host/sessions/manager.py`:**
- `persistent_user_workspace()` / `purge_persistent_user_workspace()` — 语义调整：不再管本地 workspace 目录，改为操作 `/home/.blade/` 下的 agent 状态
- `sandbox_workspace_for_session()` — 统一返回用户 home 对应的 host 路径
- 去掉 persistent vs temporary workspace 的分支逻辑

### 6. named volume 清理（D-03）

**`host/sandbox/_docker_persistent.py`:**
- `_build_user_home_volume_name()` — 删除
- `reset_user_computer()` — 去掉 volume 删除逻辑，改为清理容器 + `/home/.blade/` 内容
- `_locate_persistent_containers()` — 去掉 by_volume 查询

### 7. 环境变量精简（D-05）

| 环境变量 | 处理 |
|----------|------|
| `WORKSPACE_PATH` | 保留但改为可选，默认 `./workspace`（当前已是默认值） |
| `BLADE_AGENT_HOST_DIR` | 保留（嵌套容器场景必需），但不在文档中推荐 |
| `BLADE_OS_BASE_URL` | 已有，复用（user_id 解析需要） |
| `BLADE_OS_SERVICE_TOKEN` | 已有，复用 |
| 新增 `BLADE_USER_FILES_ROOT` | **不新增**。直接硬编码 `/opt/box/files/users`，与 blade-os 约定一致。本地开发时通过 `BladeOsClient` 不配置来 fallback 到本地 workspace |

### 8. 提示词与路径展示（最重要，影响 agent 行为）

路径从 `/workspace` 改为 `/home` 后，所有面向 LLM 的提示词和路径展示都要同步更新，否则 agent 会产生幻觉路径。

#### 8.1 PromptBuilder（`host/orchestrator/prompt.py`）

| 位置 | 当前 | 改为 |
|------|------|------|
| `_build_cwd_info()` L439-448 | `pwd` 会返回 `/workspace` | `pwd` 会返回 `/home` 或 `/home/.blade/sessions/{id}` |
| `_build_skills_prompt()` L412 | `PurePosixPath("/workspace") / rel_path` | `PurePosixPath("/home") / rel_path` |
| Solution 渲染 L217-218 | `workspace_dir="/workspace"` | 根据模式传入 `/home` 或 `/home/.blade/sessions/{id}` |

`_build_cwd_info()` 的沙盒提示文本需要更新：
- 当前："Bash 命令在 Docker 沙盒内执行，`pwd` 会返回 `{cwd}`，这是正常现象。"
- 这条保持不变（`{cwd}` 是动态值），但需确认传入的 `cwd` 已是新路径

#### 8.2 AGENTS.md.j2 模板变量

`{{ workspace_dir }}` 由 `SolutionRenderContext.workspace_dir` 注入（`host/solutions/prompt_renderer.py:28`），当前在沙盒模式下硬编码为 `"/workspace"`（prompt.py L218）。

**改为**：根据会话模式传入实际 working_dir（`/home` 或 `/home/.blade/sessions/{id}`）。

受影响的模板：
- `vibe-coding-v2/roles/default/AGENTS.md.j2` L3: `工作区：{{ workspace_dir }}`——云电脑模式下会显示 `/home`，语义正确

#### 8.3 blade-cli SKILL.md

`core/builtin_skills/builtin/blade-cli/SKILL.md` L185:
```
blade session copy-file abc12345 "output/年度报告.pptx" --out /workspace/report.pptx
```
改为 `/home/report.pptx`（或相对路径 `./report.pptx`）。

#### 8.4 路径展示层

| 文件 | 作用 | 变更 |
|------|------|------|
| `host/paths.py` L9 | `_SANDBOX_ROOT = "/workspace"` | → `/home` |
| `host/paths.py` `as_sandbox_path()` | 拼接 `/workspace/...` 展示路径 | → `/home/...` |
| `host/tool_host/_util.py` L40 | host 路径替换为 `/workspace` | → `/home` |
| `host/tool_host/_path_resolution.py` L9 | `_SANDBOX_WORKSPACE_PREFIX = Path("/workspace")` | → `/home` |
| `server/routes/_session_file_helpers.py` L110 | `candidate.relative_to("/workspace")` | → `/home` |

#### 8.5 workspace tree 注入

`host/orchestrator/chat.py` L1001-1007: 首条非空消息注入工作区目录树。
- 当前基于 `user_workspace`（host 路径）生成 tree
- 改为基于新的 user home host 路径生成
- tree 展示的根节点名称要与容器内路径一致

#### 8.6 背景日志路径

`host/sandbox/docker_bg.py` L28: `BACKGROUND_LOG_PATH_PREFIX = "/workspace/.agent/bg_logs"`
- 改为 `/home/.blade/bg_logs`（与 `.blade/` 统一管理）或保持在 working_dir 下

#### 8.7 compaction archive hint

`host/orchestrator/prompt.py` L71-79 `_COMPACTION_ARCHIVE_HINT`:
- 提到 `.agent/artifacts/xxx/call-1.json` 相对于工作目录——语义不变，但需确认 `.agent/` 目录在新结构下的位置

### 9. 本地开发兼容

当 `BLADE_OS_BASE_URL` 未配置时（本地开发），退回现有行为：
- 不挂载 blade-os 用户目录
- 使用本地 `workspace/{session_id}/workspace` 作为 bind mount
- 这样本地开发不依赖 blade-os

## 测试策略

- 单测：路径解析、container spec 构建、baked md 复制逻辑
- 集成测试：需要 Docker，验证挂载和 working_dir
- 手动验证：云电脑模式下文件在 blade-os 文件管理器可见
- **提示词回归**：验证 `_build_cwd_info()`、`_build_skills_prompt()`、AGENTS.md.j2 渲染结果中不再出现 `/workspace`
