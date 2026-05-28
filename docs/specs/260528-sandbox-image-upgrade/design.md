# 技术设计：升级系统（升级沙盒镜像）

## 架构概览

升级 = 「删持久容器 + 删 /root volume，但保留 /workspace」。目标版本是**宿主机本地已有的最新确定版本**（不需要 pull）。重建发生在用户下次进入持久会话时，由「持久容器创建逻辑自动选用本地最新确定版本」完成。与「重置我的电脑」的语义对比：

| 维度 | 重置（reset） | 升级（upgrade） |
|---|---|---|
| 显式 pull 新镜像 | 否 | 否（目标版本本就在本地） |
| 删除持久容器 | 是 | 是 |
| 删除 `/root` volume（`blade-home-{user}`） | 是 | 是（拿新镜像烘焙内容） |
| purge `/workspace` 用户工作目录 | **是** | **否**（保留用户个人文件/配置） |
| 停止活跃持久会话 | 是 | 是 |

删容器后，用户下次进入电脑模式会话时，`_ensure_persistent_container` → NotFound → `_create_container` 用「本地最新确定版本」创建容器；`/workspace` bind mount 不变，`/root` volume 重新从新镜像烘焙内容初始化。

## 数据流

```
前端 SettingsDialog「升级系统」按钮
  ├─ 打开设置时：GET /api/users/me/computer-upgrade
  │     → { upgrade_available, reason, current_version, target_version }
  └─ 点击升级 + 二次确认：POST /api/users/me/upgrade-computer
        → engine.upgrade_user_computer(user_id)
            ├─ 停止该用户活跃持久会话
            ├─ 删除持久容器 + 删除 /root volume（不 purge workspace、不 pull）
            └─ 返回 UpgradeResult
        → 下次持久会话创建容器时自动钉到本地最新确定版本
```

## 版本检测逻辑（D-02 / D-02b / D-03）

核心 helper：`resolve_newest_local_sandbox_image(client, configured_image) -> (full_ref, version) | None`
- `repo` = 从 `configured_image`（`build_sandbox_config(self._config).image`）剥掉 tag。
- `client.images.list(name=repo)`，收集所有 `repo:X` 中 `X` 能解析为 semver（`^v?\d+\.\d+\.\d+$`）的 tag，取最大者。忽略 `latest` / `manual-*` 等。
- 返回 `(f"{repo}:{tag}", (major,minor,patch))` 或 `None`（本地无确定版本）。

**持久容器创建（D-02b）**：`_create_container` 中，仅当 `self._is_persistent` 时把 `image` 替换为 `resolve_newest_local_sandbox_image(...)` 的结果（None 时回退 `self._image`）。临时路径不变。

**检测（`get_computer_upgrade_status`）**：
- 当前版本：按持久容器名 `client.containers.get(name)` → `container.attrs["Config"]["Image"]` 取 tag。
- 目标版本：`resolve_newest_local_sandbox_image(...)`。
- 判定（返回 `current_version` / `target_version` 字符串供前端文案）：
  - 无持久容器 → `upgrade_available=false, reason="no_container"`。
  - 本地无确定版本 → `upgrade_available=false, reason="no_target"`。
  - 当前 tag == `latest` → `upgrade_available=true, reason="current_latest"`（无法判断 latest 是否最新，始终允许升级到目标）。
  - 当前 semver ≥ 目标 semver → `upgrade_available=false, reason="up_to_date"`。
  - 当前 semver < 目标 semver → `upgrade_available=true, reason="upgrade_available"`。

## 文件清单

### host（核心实现）

- `host/src/blade_agent/host/sandbox/_docker_persistent.py`
  - 新增 `upgrade_user_computer(user_id, client, target_image) -> UpgradeResult`：
    - `client.images.pull(target_image)`（用 `asyncio.to_thread` 包裹，与文件内现有 `to_thread` 风格一致）。
    - 复用 reset 里的容器查找（label + volume filter）与删除逻辑。
    - 删除 `/root` volume。
    - **不** purge workspace。
    - 清理 `_persistent_deps_installed` memo。
  - 新增 `read_persistent_container_image(user_id, sandbox_type, client) -> str | None`：按容器名读取当前镜像引用，供检测用。
  - 新增 `UpgradeResult` dataclass（含 `success` / `pulled_image` / `removed_containers` / `removed_volume` / `error_msg`）。可考虑与 `ResetResult` 共享或并列；保持简单即可。
  - 可复用：抽出 reset 内部「查找+删容器+删 volume」的私有 helper 供两者共用（避免重复），但**不要过度抽象**，若改动面太大则各自保留一份相似逻辑。

- `host/src/blade_agent/host/sandbox/docker.py`
  - 透传导出 `upgrade_user_computer` / `read_persistent_container_image` / `UpgradeResult`（参照现有 `reset_user_computer` 在 `__all__`(:75) 与 import(:28) 的写法）。

- `host/src/blade_agent/host/engine.py`
  - 新增 `async def upgrade_user_computer(self, user_id) -> UpgradeResult`（参照 `reset_user_computer`:718）：
    - 停止该用户活跃持久会话（复用 `list_active_persistent` + stop + drop_session_async + update_status 那段，可抽私有 helper `_stop_active_persistent_sessions(user_id)` 给 reset/upgrade 共用）。
    - 目标镜像 = `build_sandbox_config(self._config).image`。
    - 调 `upgrade_docker_user_computer(user_id, docker.from_env(), target_image)`。
    - **不**调用 `purge_persistent_user_workspace`。
  - 新增 `def get_computer_upgrade_status(self, user_id) -> {...}`（同步即可，内部调 docker 时用 to_thread 或保持同步轻量）：返回 upgradable / reason / current_image / target_image。

### server（API）

- `server/src/blade_agent/server/routes/user_preferences.py`
  - 新增 `GET /api/users/me/computer-upgrade` → 返回 `ComputerUpgradeStatusResponse { upgradable: bool, reason: str, current_image: str | None, target_image: str }`。
  - 新增 `POST /api/users/me/upgrade-computer` → 调 `engine.upgrade_user_computer`，失败 raise HTTPException(409)，成功返回 `UpgradeComputerResponse`（参照 `reset_my_computer`:70）。

### web（前端）

- `web/packages/agent-kit/src/client/resources/user-preferences.ts`
  - 新增 `getComputerUpgradeStatus()` (GET) 与 `upgradeComputer()` (POST)，参照同文件 `resetComputer()`:38。
- `web/packages/agent-kit/src/client/types/rest.ts`（或对应 schema 文件）
  - 新增对应响应类型。
- `web/apps/web/src/react/api/user-preferences.ts`
  - 导出 `getComputerUpgradeStatus` / `upgradeComputer`。
- `web/apps/web/src/components/settings/SettingsDialog.tsx`
  - GeneralPanel 在「重置我的电脑」（:415-430）旁新增「升级系统」区块：
    - 打开设置时拉取升级状态（用 TanStack Query，禁止 useEffect+fetch，遵循项目 React 约定）。
    - 按钮：可升级时高亮可点；不可升级时置灰 + 文案（已是最新 / 当前部署无确定版本 / 尚未创建电脑）。
    - 点击 → 二次确认弹窗（复用现有 reset 的确认弹窗模式/组件），文案见 D-06。
    - 升级进行中 loading + 禁用。
  - 确认弹窗的父级状态/回调参照 `onRequestResetComputer` / `resettingComputer` 的现有 props 传递方式。

## 关键决策落地映射

- D-01：仅在 engine/persistent helper 操作 `is_persistent` 持久容器；不碰临时容器路径。
- D-02/D-03：检测逻辑见上「版本检测逻辑」。
- D-04：`upgrade_user_computer` pull + 删容器/volume，**不** purge workspace。
- D-05：engine 层停止活跃持久会话；前端确认弹窗告知中断。
- D-06：前端确认弹窗文案。

## 测试策略

- host：单测 `upgrade_user_computer`（mock docker client，验证 pull 被调用、容器/volume 被删、workspace 不被 purge）；检测逻辑单测（四种 reason 分支）。参照现有 reset 相关测试风格。
- server：路由层可加轻量测试（mock engine）。
- 前端：手动验证按钮三态 + 二次确认文案；若有 browser 工具做端到端冒烟。
- 回归：确认临时会话相关测试全绿，且 `reset_user_computer` 行为不变（仍 purge workspace）。

## 安全 / 边界

- pull 失败：返回错误，不删任何容器（先 pull 成功再删）。
- 删容器/volume 失败：返回错误信息，workspace 数据始终安全（从不在本流程删 workspace）。
- 权限：endpoint 用 `deps.get_current_user_id`，只能升级自己的电脑（与 reset 一致）。
- 并发：沿用 `_persistent_container_locks`，避免与正在 ensure 的容器创建竞态（如有必要在升级时获取同一把锁）。
