# R19：扩展离线行为测试接入 CI

关联：Closes #3259；Related to #3240。基于 R03 提交 b91fbf9。

## 设计与覆盖面

保持现有 build-browser-extension job、路径过滤、Python collection/6 分片和 native 检查。现有构建后增加 typecheck 与 test:unit；local_check 调用同一组带 --fail-if-no-match 的扩展命令。构建先生成 background 导入的 socket-command 和 smoke 校验的 CSS，单元脚本本身不启动浏览器或服务。

快门禁明确列出 25 个 Node 文件和 R03 的 sidepanel-sdk-contract.test.ts。每个输入文件存在性、非空 Node 选择、进程退出码均强制检查；Vitest 不开启 passWithNoTests。Chrome/Playwright 的四个 *.browser.test.mjs 由独立 test:browser 脚本选择，不混入离线门禁。沿用 workspace 已有 Vitest，无新增依赖或 lockfile 修改。

消费边界：R03 的实际 SidePanelApp 首发 callback、真实 AgentSession、后台 sidepanel:command/control、窗口/标签归属，以及现有 auth、CDP helper、接管、截图、交互 mock 测试。SDK 测试增加准备→连接→接受→显示会话的行为顺序断言，替换 smoke 中对应创建/绑定/首发源码形状断言。已退役 Python create_socket_bridge 与本地 chat:end 发射形状不再是当前运行契约；不恢复旧桥，runner 投影仍由后端测试负责。其他 smoke/manifest/build 断言保留。

非目标：全量测试重组、浏览器验证环境、Python 分片调整、运行协议变更、远端提交或发布。

## 验证证据

使用官方 pnpm 10.33.0，冻结 lockfile 安装至本 worktree 自有 node_modules。

- web 下 pnpm --fail-if-no-match --filter @blade/browser-extension build：聊天、ARIA、Socket 三份生产构建通过
- 同一 filter 的 typecheck 与 test:unit：通过；25 个 Node 文件，Node runner 报告 34 tests / 34 pass / 0 skipped，原有自定义 check 文件另输出 174 条 check 成功；SDK Vitest 1 file / 1 test 通过
- 临时将实际首发选项 kbIds 清空：SDK 行为测试退出 1
- 临时删除后台窗口归属校验：sidepanel-window 行为测试退出 1
- 临时搬动完整 getSidePanelTab 函数、不改变行为：sidepanel-window 仍通过
- 不存在 pnpm filter、缺失 Node 输入文件、空 Node 选择、Vitest 无匹配选择：均退出 1，未静默成功；所有临时变更均已恢复
- bash -n local_check.sh、node --check 单元脚本、git diff --check：通过

限制：本切片未运行真实 Chromium/Playwright；mock 和生产构建通过不能视为真实浏览器验收。未跑 local_check 全量 Python/Go 套件，其 collection、分片、串行例外和 native 调用保持原样。

提交 hook 的 native --staged 检查因 ci.yml 变更选择全体 561 个模块；首次重定向 uv 缓存后因环境缺少 Python 配置的 clang 失败；后续用命令级 CC=gcc / CXX=g++ 重跑原 hook，并通过 CPU affinity 限制资源占用。未改变 native 检查脚本、CI 或本地调用。

GCC 重跑实际开始编译并已产出部分模块；按整合负责人的要求，已用 SIGINT 取消本任务拥有的待提交 hook，保留全部 staged 改动并导出相对 R03 的 binary patch，未生成 R19 commit。完整 native 验证交由整合后的最终源码统一执行；本切片不声明 native 全量通过。
