# 实施计划：多电脑协同（remote-computer）

分 5 个 PR 交付，每个 PR 独立可用、独立验收。

## PR 1 — 能看见电脑、能选电脑

- [x] 1. `session_computers` 表与迁移
  - `server/.../db_models.py` 加 `SessionComputerRow`（复合主键 + 两个索引）
  - 新增 alembic revision，`_table_exists` 幂等保护
  - _需求：2、9_

- [x] 2. `session_computer_store.py`
  - 启停（幂等 upsert）、按 session 列出、按 daemon_id / session_id 清理
  - `is_online(last_seen_at, now)`，阈值 90 秒，`now` 可注入
  - 「本会话可用」推导：主运行时恒 true 且不可停止
  - 电脑寻址：label 大小写不敏感 + `dmi_` id，撞名报错
  - _需求：1、2、3_

- [x] 3. `routes/remote_computers.py` 的 list / info / PUT enabled
  - 统一守卫：会话归属、电脑归属、可用性、在线（按端点开关）
  - `info` 从 `blade_home` 推出主目录，一并返回 allowed_paths / runtimes
  - 注册进 app 路由表
  - _需求：1、2、3、4、9_

- [x] 4. 关联行的连带清理（卫生，非正确性）
  - `DELETE /api/daemon/instances/{id}` 删除电脑时清掉该 daemon 的关联行
  - 会话删除不逐入口追：列表由 daemon_instances 驱动渲染，孤儿行读不到，
    避免「逐入口打补丁」。留一次批量清理到后续
  - _需求：1、9_

- [x] 5. CLI `remote-computer` 命令组骨架 + list / info / start / stop
  - `internal/cmd/remote_computer.go`，注册进 `root.go`
  - 会话 id 取 `BLADE_SESSION_ID`，`--session` 可覆盖
  - 文本表格 + `--json` 两条输出路径；label 渲染前剥控制字符
  - _需求：1、2、3、4_

- [x] 6. 测试
  - store 单测（启停幂等、主运行时、在线阈值 89/91/空、清理）
  - 路由单测（跨用户 404、撞名 409、离线仍可登记）
  - Go 单测（参数校验、两种输出格式）
  - _需求：1、2、3、4、9_

## PR 2 — 能操作电脑

- [ ] 7. exec 接口
  - `POST /{computer}/exec` + `DELETE /{computer}/exec/{execution_id}`
  - prepare → execute → cancel 三段式，复用 `DaemonRegistry.send_request`
  - 相对 cwd 拼主目录；默认 cwd = 主目录；默认超时 120 秒
  - _需求：5、9_

- [ ] 8. 文件接口 fs/list|stat|read|write|mkdir|remove|move|copy
  - 映射到现有 daemon RPC，`agent_access: true`
  - 读方向新增 `MAX_DAEMON_RPC_READ_SIZE = 12MB`（uvicorn ws_max_size 16MiB ÷ base64 4/3），
    写方向复用既有 `MAX_DAEMON_RPC_FILE_SIZE = 32MB`，超限 413
  - 读之前先 `path_info` 拿大小再决定取不取，绝不先读进来再判断
  - 落地前拿一个 20MB 文件实测一次 daemon 读方向，确认 16MiB 天花板确实存在
  - _需求：6、9_

- [ ] 9. CLI exec + ls / stat / cat / write / mkdir / rm / mv / cp
  - `exec` 退出码透传远程退出码；SIGINT 发取消并以 130 退出
  - `cat` 检测二进制并提示改用 `pull`
  - `rm` 非空目录需 `--recursive`
  - _需求：5、6_

- [ ] 10. 测试
  - 路由单测：未启动 403、离线 409、超限 400、下发参数形状
  - Go 单测：退出码透传、取消路径、二进制拒绝
  - _需求：5、6、9_

## PR 3 — 能搬文件

- [ ] 11. CLI `push` / `pull`
  - 递归遍历 + size-only 比对 + `--force` 强制覆盖
  - 按需建目录；不删除目标端多余文件
  - 单次 500 文件上限，超限开始前拒绝
  - 遇到超过单文件上限的文件：跳过、计入失败、继续其余，结束时列出被跳过的路径
  - 逐文件失败不中断，结束汇总成功/跳过/失败并非零退出
  - 帮助文本写明「按大小比对，不是内容级同步」
  - _需求：7_

- [ ] 12. 测试
  - `httptest` 假 server 覆盖：新增 / 大小不同 / 相同跳过 / `--force` / 部分失败 / 文件数超限 / 单文件超限跳过
  - _需求：7_

## PR 4 — 用户能在输入框里勾选

- [ ] 13. SDK 数据层
  - `agent-client` 加 `resources/computers.ts` + `schemas/computer.ts` + 导出
  - 状态判定做成纯函数放 SDK，内置 Web 不重算
  - `pnpm gen:types:check` 跑通
  - _需求：8_

- [ ] 14. `ConnectButton` 接真实面板
  - 「连接到我的电脑」从「敬请期待」换成电脑列表 + 勾选
  - 只用 `agent/` 内部依赖（`browser-extension` 别名限制）
  - 只走 `apiFetch`，不用原生 `fetch`
  - 离线标注、主运行时禁用取消、空态引导去设置页
  - _需求：8_

- [ ] 15. 测试
  - SDK 判定纯函数单测（四种组合）
  - 面板渲染：空态 / 离线 / 主运行时
  - _需求：8_

## PR 5 — 智能体知道这个能力

- [ ] 16. 内置技能 `builtin/skills/remote-computers/SKILL.md`
  - frontmatter description 写清触发场景（跨机器干活、在用户另一台电脑上执行）
  - 只写粗粒度流程与真实踩坑，不写 shell 常识和逐步命令清单
  - 加行号前缀后字符数 < 20000（用中文更省字符）
  - _需求：10_

## 交付后手动验证

- [ ] 两台机器各起 `blade daemon connect`，一个会话 start 两台，各跑 exec + push + pull
- [ ] 断开一台，验证 90 秒内列表翻离线、操作返回 409
- [ ] 沙盒会话与 daemon-backed 会话各走一遍
- [ ] Web 上取消勾选后，CLI 对该电脑的操作立刻 403

## 后续项（本期明确不做，记为 issue）

- [ ] 聊天消息流里提示「当前正在某台电脑上操作」
- [ ] 修 `read_daemon_file()`（`_session_daemon_files.py:46`）的既有隐患：它按 32MB 放行读方向，
      而 uvicorn `ws_max_size` 默认 16MiB，daemon-backed 会话下载 12MB 以上的文件会掉整条 daemon 连接
- [ ] 给 daemon 加递归 manifest RPC（带 mtime + hash），把 push/pull 升级成内容级增量
      —— 会让老 daemon 收到 `unknown_method`，属于要用户确认的兼容性变更
- [ ] 大文件分块传输（read_file/write_file 加 offset+length），同样是要确认的兼容性变更
- [ ] `/api/daemon/instances` 的在线口径从进程内内存改成查库（多副本部署下现口径会误判）
- [ ] session_computers 的孤儿行批量清理（按 session 是否仍存在）
- [ ] 电脑 A → 电脑 B 直传
- [ ] 远程交互式终端（`terminal_session_*`）与远程原生智能体（`native_*`）
