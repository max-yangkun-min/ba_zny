# 设计文档：统一用户 home 挂载

## 概念定义

| 概念 | 说明 |
|------|------|
| **持久会话**（默认） | 装过的工具和登录信息跨会话保留，同一用户共享一个容器。适合长期项目 |
| **临时会话** | 每次干净环境，会话结束自动清理容器。适合一次性任务 |
| **我的文件** | 前端左侧面板入口，浏览用户所有持久文件（对应 blade-os 用户文件目录） |
| **工作区** | 当前对话的工作目录，位于"我的文件 > 智能助手工作空间 > {session_id}" |

> 注意：不再使用"云电脑"概念。持久会话是默认模式，临时会话通过首页 `+` 菜单切换。

## 架构概览

```
宿主机                                    容器内
/opt/box/files/users/{os_uid}/       →   /root/  ($HOME, bind mount rw)
                                         ├── 文档/
                                         ├── 图片/
                                         ├── 视频/
                                         ├── 音乐/
                                         ├── 项目/
                                         ├── 数据集/
                                         ├── 智能助手工作空间/
                                         │   ├── {session_id_1}/    ← 会话1 working_dir
                                         │   ├── {session_id_2}/    ← 会话2 working_dir
                                         │   └── ...
                                         └── .blade/                ← agent 内部状态（隐藏）
                                             ├── AGENTS.md          ← 启动时从镜像层复制
                                             ├── cache/             ← pip/npm 缓存
                                             └── ...
```

**持久会话**: `working_dir = /root/智能助手工作空间/{session_id}`
**临时会话**: `working_dir = /root/智能助手工作空间/{session_id}`（目录结构一致，仅容器生命周期不同）

## 已完成的改动（2026-06-04）

### 前端

| 文件 | 改动 |
|------|------|
| `LeftPanel.tsx` | 改为 segment control 切换「工作区」和「我的文件」，替代垂直堆叠 |
| `HomeInput.tsx` | 移除「云电脑」按钮，默认持久会话，`+` 菜单增加「切换为临时会话」 |
| `GlobalHeader.tsx` | 导航栏只在临时会话时显示「临时会话」标签，持久会话不显示 |
| `HomeSessionItem.tsx` | 侧边栏会话标识改为「持久会话」 |
| `SettingsDialog.tsx` | 所有「云电脑」文案改为「持久环境」 |
| `config-store.ts` | `persistentDefault` 默认值改为 `true` |
| `FileTree.tsx` | 文件图标从 PNG 改为分类型彩色 SVG；标签改为彩色药丸样式 |

### 后端

| 文件 | 改动 |
|------|------|
| `_engine_runtime.py` | 生产通过 blade-os 解析用户文件目录；本地/mock 默认使用 `workspace/users/{user_id}` |
| `docker.py` | sandbox 创建时自动建 `.home` → 用户文件目录的 symlink |
| `file_ops.py` | Agent 写文件时自动打「AI 生成」标签 |
| `_session_file_helpers.py` | `_resolve_sandbox_path` 支持 `.home` symlink 白名单；`_to_sandbox_path` 支持外部路径转回 `.home/...` 格式 |

### Blade OS

| 文件 | 改动 |
|------|------|
| `file_service.py` | `DEFAULT_FOLDERS` 新增「智能助手工作空间」 |

## 待完成的变更清单

### 1. 容器路径常量（D-01）

| 文件 | 当前 | 改为 |
|------|------|------|
| `host/sandbox/container_spec.py` | `WORKSPACE_MOUNT_PATH = "/workspace"` | `/root/智能助手工作空间` 或保持 `/root`，`working_dir` 动态传入 |
| `host/sandbox/container_spec.py` | `CONTAINER_AGENT_HOME = "/workspace/.home"` | `/root` |
| `host/sandbox/docker.py` | `CONTAINER_HOME = "/root"` | 删除（与 `$HOME` 统一） |
| `host/sandbox/docker.py` | `BAKED_AGENTS_MD_PATH = "/root/.blade/AGENTS.md"` | 保持（位置不变） |
| `host/paths.py` | `_SANDBOX_ROOT = "/workspace"` | `/root/智能助手工作空间/{session_id}` |
| `host/tool_host/_path_resolution.py` | `_SANDBOX_WORKSPACE_PREFIX = Path("/workspace")` | 对应新路径 |

### 2. 挂载逻辑重构（D-01, D-02）

**`host/sandbox/docker.py` _create_container 方法:**

当前:
- bind mount `workspace_dir` → `/workspace`
- `.home` symlink 指向用户文件目录
- persistent 模式额外挂 named volume `blade-home-{uid}` → `/root`

改为:
- bind mount 用户文件目录 → `/root`
- `working_dir` = `/root/智能助手工作空间/{session_id}`
- 去掉 named volume
- 去掉 `.home` symlink（不再需要，`/root/` 就是用户文件根）

### 3. baked AGENTS.md 启动复制（D-03）

容器创建后执行:
```
docker exec {container} sh -c '
  mkdir -p /root/.blade &&
  cp -n /etc/skel/.bashrc /root/.bashrc 2>/dev/null;
  cp -n /var/blade/AGENTS.md /root/.blade/AGENTS.md 2>/dev/null || true
'
```

镜像 Dockerfile 中把 AGENTS.md 放到 `/var/blade/AGENTS.md`（不放 `/root/` 避免被 mount 覆盖）。

### 4. workspace 管理简化（D-02）

**`host/sessions/manager.py`:**
- `sandbox_workspace_for_session(session_id)` → 返回 `{user_files_root}/智能助手工作空间/{session_id}`
- `local_user_home(user_id)` → 本地/mock 返回 `workspace/users/{user_id}` 用户文件根目录
- 去掉 persistent vs temporary workspace 的分支逻辑（都在同一目录结构下）

### 5. named volume 清理（D-03）

**`host/sandbox/_docker_persistent.py`:**
- `_build_user_home_volume_name()` — 删除
- `reset_user_computer()` — 去掉 volume 删除逻辑，改为清理 `/root/.blade/` 内容
- `_locate_persistent_containers()` — 去掉 by_volume 查询

### 6. 提示词与路径展示

| 文件 | 作用 | 变更 |
|------|------|------|
| `host/orchestrator/prompt.py` `_build_cwd_info()` | 展示 cwd | 传入 `/root/智能助手工作空间/{session_id}` |
| `host/orchestrator/prompt.py` `_build_skills_prompt()` | 技能路径 | `/root/...` 前缀 |
| `host/paths.py` | 路径展示 | `_SANDBOX_ROOT` → 新路径 |
| `host/tool_host/_path_resolution.py` | 路径解析 | 新前缀 |
| `host/tool_host/_util.py` | host→sandbox 路径替换 | 新路径 |
| `server/routes/_session_file_helpers.py` | REST API 路径解析 | `/workspace` → 新路径 |
| `core/builtin_skills/builtin/blade-cli/SKILL.md` | CLI 示例 | 更新示例路径 |

### 7. server 端路径解析

**`server/routes/_session_file_helpers.py`:**

当前 `_resolve_sandbox_path` 中:
- `.home` symlink 白名单逻辑可以去掉（不再有 `.home`）
- `_to_sandbox_path` 的 symlink fallback 可以去掉
- 替换 `relative_to("/workspace")` → 新路径

前端"我的文件"不再请求 `.home` 路径，而是直接浏览 `/root/` 下的内容。`LeftPanel.tsx` 中 `rootPath` 从 `.home` 改为直接读用户文件根。

### 8. 环境变量

| 环境变量 | 处理 |
|----------|------|
| `WORKSPACE_PATH` | 保留，作为本地开发 fallback |
| `BLADE_AGENT_HOST_DIR` | 保留（嵌套容器场景） |
| `BLADE_OS_BASE_URL` | 已有，复用 |

### 9. 本地开发兼容

当 `BLADE_OS_BASE_URL` 未配置时（本地开发 / mock）：
- mock user 默认使用稳定 user_id `-1`
- 用户文件根目录为 `workspace/users/{user_id}`
- 会话工作区为 `workspace/users/{user_id}/智能助手工作空间/{session_id}`
- sandbox 容器挂载用户文件根目录到 `/root/`

## 测试策略

- 单测：路径解析、container spec 构建
- 集成测试：需要 Docker，验证挂载和 working_dir
- 手动验证：
  - 持久会话创建文件 → Blade OS 文件管理器"智能助手工作空间"可见
  - "我的文件"面板显示完整用户目录
  - 临时会话结束后文件不保留
- **提示词回归**：验证 LLM 提示词中不再出现 `/workspace`，路径与容器内 `pwd` 一致
