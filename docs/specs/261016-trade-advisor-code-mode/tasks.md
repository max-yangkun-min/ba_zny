# 实施与验收进度

- [x] 建立独立目录/分支，固定 main 与 Code Mode PR 来源并校验对象。
- [ ] #3660：复核并修复 BA，运行 Go/Node 回归、真实 Python 沙盒、取消、身份与浏览器验收。
- [ ] #3660：备份并部署 dev16 BA/runner，验证迁移、配套运行库和回滚。
- [ ] #3661：市场数据契约、供应商适配、批量缓存、证据、免费历史来源核验。
- [ ] #3662：策略文件包、运行 schema、对话与可视化、不可变版本及旧资产导入。
- [ ] #3663：公开 SDK + lazy tools + Code Mode 的统一真实研究执行。
- [ ] #3664：选择确认式工作台、消息与版本产物、移动端及恢复。
- [ ] #3665：后台条件观察、调度、投递与额度去重。
- [ ] #3666：严格历史准入、回测、复盘、实际交易、版本比较和整体收口。
- [ ] 每阶段真实页面/数据/异常用例，更新 docs/验收报告.md，部署后回归。

## 本轮发现

### #3660 于 2026-10-16 更新后的实际状态

- [x] 重新读取 issue（更新于 06:59:12Z），确认旧 PR 已关闭未合并；本轮只处理 BA。
- [x] 官方 TS AST 禁止静态、动态、嵌套及类型 import，force 同样阻断，工具调用为零。
- [x] 三个能力域共用目录和声明；缺省 outputSchema 为 Promise<any>；平台文件工具保留会话权限。
- [x] 新版 Node 26 项、Go Linux 全量、相关 race、真实 Python 沙盒及三个域贯通通过。
- [x] UI 协议三项与离线 SDK 消费通过；e70cf48 已部署 dev16，账号、授权、挂载保留，官方迁移及部署后烟测通过。
- [ ] 已登录生产模型会话的完整页面端到端与主动回滚演练；不能用匿名入口或协议 fixture 替代。

下面为此前旧协议的过程记录，不作为新版验收状态；最新证据见 `docs/验收报告.md`。

- Code Mode 虚拟编译入口在 Windows 的斜杠形态不同，真实 TS 检查误报 6053；修复匹配后重新回归。
- 修复后 Node 12/12、Go codemode/lazytools/serverapi 通过；dev16 Linux 六包全通过。真实隔离沙盒 TestCodeModeDockerPython 通过：10000 行 319010 字节，模型结果 607 字节，计算链约 3.39 秒；JSON 参数 319025 字节、文件引用 42 字节；CPU 死循环取消与 Python 进程释放通过。日志位于 `/opt/blade-code-mode/{linux-tests,sandbox-acceptance}.log`。
- 公开 SDK ToolProvider 原本未声明/传递 outputSchema，已补齐可选返回契约及真实 tools/list、tools/call 回归；8/8 定向用例、SDK 类型检查通过，SDK 全套 655 通过、2 跳过，public-api 报告同步增加一个可选字段。四个 SDK 包及 BA 网页构建通过。
- Linux 全量 Go 回归除 runner 的 root 权限测试外均通过；移除 DAC_OVERRIDE/DAC_READ_SEARCH 后 runner 包全量通过，未修改测试或业务逻辑绕过 EACCES。codemode/lazytools/sessionmcp 的 Linux race 通过。浏览器新用例 3/3 通过：桌面/手机的流式工具结果、折叠展开、刷新历史及停止按钮的会话归属；该浏览器传输使用受控协议 fixture，不能称为真实模型或生产会话验收。
- BA/runner 已部署 363eaa5，生产账号/授权/挂载保留，部署后真实沙盒及桌面/手机登录入口通过。配套 SDK 离线包的独立 strict 检查发现 Windows 打包漏依赖，正在修复并重新打包；此问题解决前不进入应用真实接入。
- Windows symlink 权限限制导致 sessionmcp 测试失败；需要在 Linux 目标验证，不将其标为通过。
- Go 默认代理不可达，使用 goproxy.cn 获取依赖，保持校验开启。
- dev16 五年名单采集单元达到 4 小时限时后停止；progress 记录 1087/1212、三次单日超时。状态文件残留 running 不代表进程仍运行，不代表历史准入通过。

本文件与配套验收记录只登记实测结果；暂不创建 PR。
