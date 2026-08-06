# 实施计划

按可交付价值拆成三个 PR，每个都能独立合并并单独验证。不按代码分层拆——按层拆会造成
"后端改了前端没跟上"这类问题。

- [x] 1. 沙盒监听进程反查
  - 在 `host/` 下新增观测模块：读 `/proc/net/tcp[6]` 拿 LISTEN 的 socket inode，
    遍历 `/proc/<pid>/fd` 反查 pid，读 `cmdline` 和 `cwd`
  - 脚本通过现有 `command_runner` 执行，替换 `sessions.py` 里
    `_sandbox_listening_ports` 现在那段只读端口的实现
  - 命令行摘要截断规则（保留可执行文件名和前几个参数）
  - 单元测试用真实格式的 `/proc/net/tcp` 文本，不起容器
  - 这个 PR 单独合并后行为不变，只是拿到的信息变多了
  - _需求：1.4、1.5_

- [x] 2. 端口归属改由观测决定（只加不删）
  - 原计划在这一步删掉 `service_name`，实际做不到：服务名同时是幂等键，删了它
    申请接口就必须同时改，而申请接口一改 CLI 和提示词就得跟着改，等于把任务 3
    一起做完。所以这一步只加不删，`service_name` 留着继续当幂等键，但不再参与
    归属判定，中间状态是自洽的。
  - 数据模型：加 `last_command`（alembic + SQLite 补列，纯 ADD COLUMN）
  - 归属判定：cwd 最长前缀匹配到项目 / 会话工作区，冲突时以观测为准
  - `sync_port_observations` 取代 `mark_port_leases_active`，一次写回运行信息和归属
  - `deps.py` 的 `_port_inventory` 和 REST 端口现状带上 `command`
  - 迁移测试：SQLite 老库升级后归属不变；PG 走 `test_pg_portability.py`
  - _需求：1.2、1.3、1.4、1.5、3.1、3.2、3.3、5.1、5.2、5.3_

- [x] 3. 申请与归还改为按端口寻址，提示词同步
  - 删 `service_name` 和它的唯一约束（SQLite 要整表重建），迁进 `last_command`
  - 观测到没登记过的端口时直接建立归属——任务 2 做不了这件事，因为服务名非空
    且是唯一键，观测给不出名字
  - `POST /ports/acquire` 去掉服务名和 `env_var`，幂等改判"有没有从未被监听过的端口"，
    发新端口时在消息里列出已持有的端口和最近运行的命令
  - `DELETE /ports/{port}` 路径参数换成端口号
  - `cli/internal/cmd/port.go`：`acquire` 去掉参数，`release` 收端口号，
    `list` 显示每个端口在跑什么
  - `AGENTS.md.j2` 和 `start-app/SKILL.md` 重写端口段落
  - `port_test.go` 三个子命令；`test_app_dev_solution_policy.py` 的提示词断言同步
  - _需求：1.1、2.1、2.2、2.3、2.4、2.5、3.4、3.5、4.1、4.2、4.3、4.4_

- [x] 4. 对抗性审查后的修复
  - 四个独立视角（正确性 / 并发事务 / 安全边界 / 迁移覆盖面）审查后逐条复核，
    改掉其中十余项，另有若干条评估后不改并写明理由，见 PR 描述。
  - 影响最大的三条：`acquire` 的幂等设计本身是错的（见 design.md 的申请端口一节）；
    命令行摘要的脱敏理由写反了（砍尾部而密钥在头部）；迁移没回填 `last_active_at`，
    升级后第一次申请端口会把该用户其它应用的端口全部收走。

## 风险与实际结果

- 删列的整表重建是唯一有数据损坏风险的动作，两个库都实测过：PostgreSQL 上先升级到
  删列前一版、插入三条带服务名的租约（一个项目两个端口 + 一个草稿会话）、再升到
  head，归属、端口、预览路径全部保留，服务名迁进 `last_command`，唯一约束只剩端口；
  SQLite 侧由 `test_port_lease_migration_keeps_ownership_of_running_apps` 覆盖同一组数据。
- 任务 3 改的是 `blade port` 的对外语义，提示词和 CLI 在同一个 PR 里改，不留不一致窗口。
- 删掉服务名之后，「转移草稿端口到项目时服务名冲突」这个错误分支成了死代码：转移只改
  归属不改端口，碰不上端口唯一约束。相关分支和它的两个测试一并删除，原来那个冲突用例
  改写成「草稿和项目的端口合并到项目名下」。
