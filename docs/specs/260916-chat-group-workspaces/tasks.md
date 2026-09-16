# 实施与验证

- [x] 分组目录创建、session 创建与移动、标准上下文、并行执行。
- [x] 删除文件的显式选项与安全目录范围。
- [x] SDK 和内置 Web 接通创建、移动、删除及目录刷新。
- [x] 针对性回归、类型生成校验、lint 与真实运行验证。
- [x] 同一 PR 交付，关联 issue 并跟进 CI/review（最终状态见 PR 检查与 review）。

## 验证证据

关联 issue：#2803；PR：#2805。整体一个 PR，不拆架构层 PR。

| 验证 | 结果 |
| --- | --- |
| 分组、目录切换、orchestrator、指令和 Context 投影相关 7 个测试文件，`-n 4 --dist loadfile --timeout=30` | 190 passed；新增 AskUser 移动场景后相关子集 92 passed |
| TypeScript SDK 全量测试 | 348 passed；增加分组移动事件回归后会话文件 73 passed |
| 内置 Web 会话行、创建会话与分组弹框测试 | 21 passed |
| Python SDK 会话与模型测试 | 9 passed |
| Web 全 workspace typecheck（含 SDK、扩展）与公共 API 报告检查 | 通过 |
| Ruff 全仓、修改路由 Pyright、测试时长基线检查与 6 分片覆盖检查 | 通过 |
| `pnpm --dir web --filter @agent/web build` | 生产构建通过 |
| pre-commit 原生编译与生成 Socket 类型检查 | 10 个受影响模块编译通过；`gen:types:check` 通过 |
| 最终相关后端回归（9 个文件） | 205 passed；含创建资格、分组删除期间新成员加入时保留共享文件、CD 与底层目录写入不能绕过分组绑定、删除提交前移出仍保留会话与历史 |
| 移动提交时重新检查运行状态 | 分组/索引相关 34 passed；验证路由预检查后启动会话仍返回 409 且保持原目录和归属 |
| 生命周期收口验证 | 扩大至聊天/压缩/运行时的相关回归 249 passed；新增资源未触碰与目录快照断言后分组/索引子集 25 passed |
| 删除请求取消 | 分组路由 8 passed；断开请求后仍完成已开始的删除收尾 |
| 运行时删除、sandbox Engine、持久目录回归 | 41 passed |
| Review 删除边界回归 | 分组路由/目录/存储 25 passed；真实 PostgreSQL 全量 35 passed（含并发删除与创建/移入 2 项）；符号链接在打开前/后替换均不误删目标 |
| 删除共享文件保留组目录后的回归 | 12 passed；其他会话可继续在空目录中工作 |
| 真实本地 sandbox 冒烟 | 使用 `registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.26`，将临时用户 Home 挂到 `/root`；真实容器命令验证共享文件、两个命令同时执行、独立 skills 路径、A→B 不搬文件、删除 session 保留文件，全部通过；容器已清理 |
| 上下文读取耗时 | 临时 SQLite + 用户目录，500 次平均约 0.30 ms；读取在 `asyncio.to_thread` 中；聊天主循环判断共享目录复用已读取的 SessionInfo |

本机是 macOS，`test_flexible_workspace.py` 两条旧复制测试依赖 GNU `find -printf`，原文件和生产复制实现均未修改；本地相关回归排除这两条，Linux CI 继续执行。未进行真实 LLM 多助手业务跑测或生产部署；实际容器验证覆盖文件和路径层，Python 回归覆盖路由、Context 和执行租约。
