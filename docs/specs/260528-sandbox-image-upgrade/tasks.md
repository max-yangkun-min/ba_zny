# 实施计划

- [x] 1. 后端：升级检测 + 执行逻辑
  - `_docker_persistent.py`：抽出 `_locate_persistent_containers` 共享 helper；新增 `upgrade_user_computer`（pull 目标镜像 → 复用 reset 的删容器+删 /root volume）、`read_persistent_container_image`、`UpgradeResult`
  - `docker.py`：透传导出新符号
  - `engine.py`：`upgrade_user_computer`（停活跃持久会话 + docker 升级，**不** purge workspace）、`get_computer_upgrade_status`（latest/no_container/up_to_date/可升级 四分支）
  - `user_preferences.py`：`GET /api/users/me/computer-upgrade`、`POST /api/users/me/upgrade-computer`
  - _需求：需求 1、2，决策 D-01~D-05_

- [x] 2. 前端：升级系统按钮 + 二次确认
  - `user-preferences.ts`(agent-kit)：`getComputerUpgradeStatus` / `upgradeComputer`
  - `rest.ts`：OpenAPI 类型补充
  - `SettingsDialog.tsx`：GeneralPanel 新增「升级系统」区块（TanStack Query 拉状态、按钮三态、二次确认弹窗），文案用业务语言
  - _需求：需求 3，决策 D-06_

- [x] 3. 验证
  - ruff / pnpm lint / typecheck 通过；4 个失败测试经验证为 main 上既有失败，与本次改动无关
  - 确认临时会话逻辑零改动、文件未超 1500 行
  - _需求：需求 4_

## 备注

- `reset_user_computer` 在仓库中本就无专门单测（既有约定）；升级逻辑是对已发布 reset 链路的薄封装，未额外补单测。
- 升级与重置的唯一语义差异：升级先 `docker pull` 目标镜像、且**不** purge `/workspace`（保留用户个人文件/配置）；两者都删持久容器 + `/root` volume。
