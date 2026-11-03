# 模块效果基线

`memory.json` 在独立测试账号按顺序发送。每次等原 requestId 被 runner 消费并结束，再发送下一条输入核对实际 Context。重启后再次核对正文、revision 和来源。来源隔离、容量与冻结输入由 `tests/memory.test.ts` 检查。

从实际执行保存 JSON：`commit、model、samples`；每个样本含 `id、requestId、executionId、before、after、nextContext、durationMs、usage`。`usage` 保留 BA 返回的真实用量（接口未提供时明确写 unavailable）。执行 `node scripts/check-memory-benchmark.mjs <证据.json>`。报告记录人工判断与失败案例；保持模型、输入材料和验收口径一致进行比较。

`mod.json` 保留早期带实现提示的工程基线。普通用户效果使用 `user-scenarios.json`：只发送 input，checks 留给验收者，允许回答正常业务澄清。每组保留实际前置状态、选中的界面、用户原话和失败记录；状态不同的插入案例单列，不混算首次成功率。

固定 Flash 的五项工程基线仍保存原始结果。保存模型实际执行、首次宣布完成时的检查、修复轮数、调用与耗时，并逐项执行浏览器动作、刷新和数据核对。证据结构见场景文件；运行 `node scripts/check-mod-benchmark.mjs <证据.json>` 检查完整性。

`events.json` 固定期限、短回复、无关内容和引用事件；记录所用订阅修订、判断、命令、实际消费、耗时和用量，比较召回与无效唤醒。持久等待和恢复的可控时钟基线见 `tests/schedules.test.ts`、`tests/watchdog.test.ts`，部署验收补真实重启与执行证据。

管理工具必须完整进入 BA 实际装配目录。跨语言回归直接读取 PA 工具定义，再调用 BA SessionTools：在仓库根目录运行 `BLADE_PA_CYCLE_TEST=1 go -C ba test ./internal/host/sessionmcp -run TestPersonalAgentManagementToolsRemainReachable -count=1`。工具目录超过 BA 预算会静默截断，读取操作统一走 `query_work_records`，执行能力由 worker 承担。

普通用户实际结果见 [日常语言验收](../../../docs/specs/261102-pa-modular-redesign/user-validation.md)。真实工程交付结果见 [本轮验收](../../../docs/specs/261102-pa-modular-redesign/validation.md)。复测先使用测试账号正常登录，私下保存 `session.json`（base、cookie、owner、model），目录与文件分别设为 700/600；cookie 使用该账号的 pa_session，勿提交。模型设置与 JSON 记录保持一致。box 脚本读取测试盒只读 SQLite，并经公开 PA 接口操作；浏览器脚本的 `--playwright` 指向本地已安装的 Playwright 模块。

从 PA 目录执行 `node tests/pa-redesign-real-path.mjs --session=<私有文件> --output=<证据目录> --case=smoke`。同脚本支持 memory、mod-create/modify/layout/business/repair、send、answer、resume、stop、snapshot；send 可带 goal/reply。`pa-mod-real-browser.mjs` 的 create、modify、layout、business-add/business-update、broken/repair 验证实际动作，涉及原实例时用 baseline 传入先前导出；header 检查单行顶栏、放大退出、窗口标题栏占位、设置/切换及刷新，保持业务数据不变；mobile=true 检查移动视口。重新生成后先用 inspect 读取实际控件与数据，再按相同业务口径调整定位。每次比较同时记录实际实现版本，生成/修复跨版本的结果单独标注。

普通用户从实际网页输入：`node tests/pa-user-scenarios.mjs --session=<私有文件> --output=<证据目录> --case=<场景 id> --mod=<已有界面名称> --playwright=<本地模块路径>`。省略 mod 表示沿页面现状输入；记录实际请求、冻结的界面来源、runner 消费/终态和浏览器结果，再独立核对业务数据、产物与刷新结果。
