# 技术设计

## 目标

让 skill 在开发时和在 session 中运行时看到完全一样的目录结构，使得 skill 引用 `_common/` 的相对路径在两种环境下都能解析到正确文件；并支持同一 session 中并存多个组织的 skill。

## 当前状况

当前 blade-agent 把 skill 存在 session 的快照目录下，目录名采用扁平形式：

```
skill_root/
  orgA__skill_a/
    SKILL.md
  orgA__skill_b/
    SKILL.md
  orgB__skill_c/
    SKILL.md
```

这里 `orgA__skill_a` 是把 skill 的标准标识 `orgA/skill_a` 中的斜杠替换成两个下划线，压平成单层目录名。负责互转的两个函数定义在 `host/src/blade_agent/host/skills/registry.py`：

- `canonical_to_disk(skill_id)`：`orgA/skill_a` → `orgA__skill_a`
- `disk_to_canonical(dir_name)`：`orgA__skill_a` → `orgA/skill_a`

`_common/` 在当前结构下没有合适位置：

- 放到 `skill_root/_common/` → 多组织 session 中，A 和 B 的 `_common/` 会拷到同一个位置，互相覆盖。
- 沿用扁平命名放到 `skill_root/orgA___common/` → skill 用 `../_common/` 解析不到，必须写成 `../orgA___common/`，开发态和运行态又不一致。

skill_registry 服务（`/Users/yangliu35/code-space/skill_registry`）当前也按扁平命名打包：zip 顶层目录是 `orgA__skill_a/`，且把组织级 `_common/` 当作每个 skill 的子目录嵌进去，形成 `orgA__skill_a/_common/`。

## 改造后结构

把 skill 改成按组织分目录：

```
skill_root/
  orgA/
    _common/
    skill_a/
      SKILL.md
    skill_b/
      SKILL.md
  orgB/
    _common/
    skill_c/
      SKILL.md
```

这样：

- skill 在 `skill_root/orgA/skill_a/` 中执行时，`../_common/` 解析到 `skill_root/orgA/_common/`，自然看到本组织的共享代码。
- 多组织各占一个子目录，文件系统层面物理隔离，互不影响。
- 开发态目录结构一致：开发者在本地组织根目录下也是 `<org>/_common/` 与 `<org>/<skill>/` 平级。

## 改动一览

### 1. blade-agent 路径转换

两个互转函数的语义从"压平/还原"改成"按斜杠拆分/拼回"：

- `canonical_to_disk("orgA/skill_a")` → `"orgA/skill_a"`（保留斜杠，作为 `Path` 的子路径片段直接用）
- `disk_to_canonical("orgA/skill_a")` → `"orgA/skill_a"`

调用点（共 29 处）大多数是 `target_dir / canonical_to_disk(skill_id)` 这种路径拼接，函数返回值变化后行为自然正确。

注：`canonical_to_disk` / `disk_to_canonical` 是当前代码里已有的函数名，本期沿用，不重命名；后续若需要，可在另一轮重构里再改名为更直白的形式（例如 `skill_id_to_dir_path`）。

涉及文件：`registry.py`、`info.py`、`_engine_skills.py`、`tool_host/skill.py`、`server/routes/skill_data.py` 等。

### 2. 遍历逻辑改成两层

`registry.py:561` 当前是单层遍历：

```python
for dir_path in sorted(entry for entry in skills_dir.iterdir() if entry.is_dir()):
```

改成两层（先组织目录，再 skill 目录）：

```python
for org_dir in sorted(entry for entry in skills_dir.iterdir() if entry.is_dir()):
    for skill_dir in sorted(entry for entry in org_dir.iterdir() if entry.is_dir() and entry.name != "_common"):
```

注意：`_common/` 是和 skill 同级的特殊目录，遍历 skill 时要跳过。

### 3. zip 包格式

skill_registry 输出格式：

```
zip 顶层
  _common/        ← 组织级共享，独立放在顶层
    utils.py
  skill_a/        ← skill 目录名只保留 skill 名本身，不再带 org 前缀
    SKILL.md
```

调用下载接口时带上组织信息（如 URL 参数），blade-agent 解压时把 `_common/` 与 `skill_a/` 都放到 `skill_root/<org>/` 下。

由于 blade-agent 与 skill_registry 同步发布、不存在过渡期，此处只支持上述一种格式，不再处理历史扁平格式。

### 4. Python import 隔离

如果 `_common/` 内是 Python 代码（开发者写 `from _common import utils`），多组织共存会在 `sys.path` 里出现两个同名 `_common` 包，先加入的会遮蔽后加入的。

处理方式：在 skill 执行入口（即 langchain skill tool / bash skill tool 等真正调用 skill 代码的地方），临时把当前 skill 的组织目录 `skill_root/<org>/` 插到 `sys.path[0]`，调用结束后恢复，并清理 `sys.modules` 中以 `_common` 开头的条目，避免缓存带来的串扰。

子进程隔离更彻底但延迟和资源开销大，本期不做。

长期建议在 skill 文档中引导开发者用文件方式访问 `_common/`（`open("../_common/x.txt")`），避开 import 缓存问题。

### 5. API 字段策略

`_engine_skills.py:_skill_summary()` 与 `_skill_detail()` 当前返回的 dict 中含 `dir_name` 字段。目录结构改造后，该字段值从 `orgA__skill_a` 变为 `orgA/skill_a`。

- 字段保留，值改变。
- 文档中标注：前端不应用作 React key、URL 段或缓存键，应改用 `skill_id`。
- 前端 `web/packages/core/src/schemas/partner-skill.ts` 中正则 `/^[a-z0-9-]+____[a-z0-9-]+$/` 约束 partner skill 命名，需同步改成允许 `org/skill` 形式。

### 6. 测试改造

测试中约 38 处把 `orgA__skill_a` / `orgA____skill_a` 这种字符串写死在代码里。统一抽一个辅助函数：

```python
def make_skill_disk_path(org: str, skill: str) -> Path:
    return Path(org) / skill
```

测试断言全部改用辅助函数拼路径；少量专门针对路径转换函数本身的测试保留旧字符串作为输入输出对照。

## 发布协调

blade-agent 与 skill_registry 同步开发、同步部署，不存在过渡期。

- 同一窗口内合并两边代码
- 部署时尽量同窗口推上线（开发/测试环境直接一起重启即可）
- 部署期间下载接口可能出现短暂不可用，可视情况临时关闭下载入口

## 边界与风险

- **zip 包安全**：解压时严格防止路径穿越（zip 内出现 `../`、绝对路径、或符号链接指向 zip 外的位置）。
- **空 `_common/`**：允许，不应当作错误。
- **多 skill 包共享同一组织 `_common/`**：blade-agent 接收同一组织多个 skill 时，后到的 `_common/` 与前一份内容不一致 → 报错或警告。
- **大小写不敏感的文件系统（macOS 默认就是这种）**：`_Common/` 与 `_common/` 在这种系统上会被当作同一个目录，需要统一约定为小写。
- **并发 session 同时镜像同一本地源**：加锁或保证幂等。
- **本地源（BLADE_SKILL_PATHS）的目录结构**：本地源本身就是分层的（`<org>/_common/` 与 `<org>/<skill>/` 平级），改造后 resolve_skill 直接保留这一结构 copytree 即可，无需特殊适配。

## 不在本期范围

- 跨 session 的 `_common/` 内容缓存与硬链优化（每个 session 仍各自一份拷贝）。
- skill 之间跨组织共享 `_common/`（产品上不允许）。
- 子进程级别的强隔离方案。
