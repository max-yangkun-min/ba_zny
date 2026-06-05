# 需求文档：统一用户 home 挂载

## 背景

Blade OS 新增了用户级文件管理器（PR #70），每个用户有独立目录 `/opt/box/files/users/{user_id}/`。blade-agent 需要适配，让沙盒容器直接挂载用户文件目录作为 `$HOME`（`/root/`），实现用户文件的持久化和跨会话共享。工作区从原来的 `/workspace` 迁移到 `/root/智能助手工作空间/{session_id}`，让用户在 Blade OS 文件管理器中也能看到 agent 的工作文件。

## 术语

| 术语 | 含义 |
|------|------|
| 用户文件目录 | Blade OS 中每个用户的文件存储根目录 `/opt/box/files/users/{user_id}/` |
| `$HOME` / `/root/` | 容器内的用户主目录，bind mount 到用户文件目录 |
| 智能助手工作空间 | `/root/智能助手工作空间/`，存放所有会话的工作目录 |
| 会话工作区 | `/root/智能助手工作空间/{session_id}/`，单次对话的工作目录 |
| 我的文件 | 前端左侧面板中浏览用户所有文件的入口 |

## 关键决策

- **D-01**：容器 `$HOME` 统一为 `/root/`，bind mount blade-os 用户文件目录
- **D-02**：工作区改为 `/root/智能助手工作空间/{session_id}`，每个会话在用户文件目录下有独立子目录
- **D-03**：去掉 `/root` named volume（`blade-home-{user_id}`），baked AGENTS.md 改为容器启动时从镜像层复制到 `/root/.blade/AGENTS.md`
- **D-04**：blade-os 内部 user_id（自增整数）通过调 blade-os API 获取，映射 oauth sub → user_id → 文件路径
- **D-05**：精简环境变量——`BLADE_USER_FILES_ROOT` 可覆盖默认的 `/opt/box/files/users`，本地开发无需 blade-os API
- **D-06**：blade-os `DEFAULT_FOLDERS` 新增"智能助手工作空间"，用户首次登录时自动创建

## 需求

### 需求 1 — 容器内目录结构

**用户故事：** 作为智能助手用户，我希望在 Blade OS 文件管理器中能看到 agent 创建的文件，而不是只在对话侧边栏里看到。

#### 容器内目录布局

```
/root/                              ← $HOME, bind mount 用户文件目录
├── 文档/                           ← blade-os 预置
├── 图片/
├── 视频/
├── 音乐/
├── 项目/
├── 数据集/
├── 智能助手工作空间/               ← agent 会话工作区根
│   ├── {session_id_1}/             ← 会话 1 的 working_dir
│   ├── {session_id_2}/
│   └── ...
└── .blade/                         ← agent 内部状态（隐藏目录）
    ├── AGENTS.md                   ← 启动时从镜像层复制
    ├── cache/                      ← pip/npm 缓存
    └── ...
```

#### 验收标准

1. 持久会话：`working_dir = /root/智能助手工作空间/{session_id}`
2. 临时会话：`working_dir = /root/智能助手工作空间/{session_id}`（目录结构一致，仅容器生命周期不同）
3. 用户在 Blade OS 文件管理器的"智能助手工作空间"目录中能看到各会话的文件
4. `.blade/` 目录在 Blade OS 文件管理器中不可见（隐藏目录）

### 需求 2 — 前端"我的文件"

**用户故事：** 作为用户，我希望在对话左侧面板切换查看"工作区"（当前会话文件）和"我的文件"（所有持久文件）。

#### 验收标准

1. 左侧面板有 segment control 切换"工作区"和"我的文件"
2. "我的文件"始终可见可点，不依赖目录是否有内容
3. "我的文件"显示用户文件目录的完整内容（文档、图片、智能助手工作空间等）
4. 支持在"我的文件"中上传文件和文件夹

### 需求 3 — 提示词正确性

**用户故事：** 作为 agent 开发者，我需要 LLM 看到的路径与容器内实际路径一致，避免产生幻觉路径。

#### 验收标准

1. LLM 系统提示词中所有路径引用从 `/workspace` 更新为 `/root/智能助手工作空间/{session_id}`
2. `{{ workspace_dir }}` 模板变量在沙盒模式下注入实际 working_dir
3. `_build_cwd_info()` 展示的 cwd 与容器内实际 `pwd` 一致
4. `_build_skills_prompt()` 中技能路径用 `/root/...` 前缀
5. blade-cli SKILL.md 示例路径更新
6. workspace tree 注入基于实际 working_dir

### 需求 4 — 本地开发兼容

**用户故事：** 作为开发者，我在本地开发时不依赖 blade-os 也能正常使用 sandbox。

#### 验收标准

1. 配置 `BLADE_USER_FILES_ROOT` 即可指定本地用户文件目录，无需 `BLADE_OS_BASE_URL`
2. 未配置任何相关环境变量时，退回现有行为（workspace 在本地目录）
3. 本地开发时"我的文件"面板能正常显示配置目录的内容

### 需求 5 — 环境变量

#### 验收标准

1. `BLADE_USER_FILES_ROOT`：覆盖用户文件根目录（默认 `/opt/box/files/users`）
2. 不新增其他必填环境变量
3. `WORKSPACE_PATH` 保留但改为可选 fallback
