# PA 角色说明加载隔离（#3557）

## 现场证据与边界

2026-10-14 对预览 BA beta.16 的 `2026-1014-0622-c8fh0moo` 做只读检查：
角色快照存在，历史没有方案说明 Context。使用服务鉴权直接请求
`POST /internal/runner/prepare`，指定 `section=context, resume=true`，不启动
智能体、不追加业务消息、不同步资源。同一会话在 18020/18026 worker 返回
`agent-instructions-solution=present`（2735 字符），在 18024 返回
`agent-instructions-read-failed`，HOME 和工作区说明也同时 unavailable。

现场确认了真实 prepare 链的 worker 差异和共享加载失败，没有取到 18024 的
具体 discovery 错误详情，因此不能把某个具体路径错误认定为现场唯一根因。
现有代码确实会在任一 discovery error 时丢弃所有说明；角色快照能独立读成功，
并不意味着真实请求能绕过这一共享失败分支。

beta.16 还通过 `to_display_cwd(host_path)` 反推沙盒 cwd，依赖进程内 HOME
注册；未注册的分组宿主路径会被推成普通会话路径。同步最新 main 后，#3171
的 BSS 重构已使用 SessionManager 的权威 cwd，本 PR 不重复修改。

## 实现

- 方案/角色 host 快照和 HOME/工作区分别发现、读取，异常和 discovery errors
  归到各自 scope。外部来源读取失败不再丢弃已经读好的角色说明。
- 本地文件读取放入 asyncio.to_thread，两类来源并行，HOME/工作区保留一次
  runtime 批量读取，不增加沙盒请求。每次装配只执行一份共享加载流水线。
- 合并成功读取的文件，再统一选择持久 fallback、渲染和截断，保持一个
  128 KiB 总预算和 home → solution → role → workspace 的顺序。
- 不修改整体装配的超时预算。超时仍沿既有 context-load-timeout 降级；本次
  修复针对可明确归因的读取/发现失败，不新增独立超时编排。
- 失败保留 unavailable/error_code，同时记录 session、loop、scope/group、
  discovery 错误或异常栈。正常缺少说明仍为 absent。

公开 API、Context atom 名称和 Go 准入/投影不变。REST/流式均消费同一持久
Context。PA 主助手与 worker 是各自会话，均走此链；BA 的 Agent 子循环也
使用同一装配器。daemon 的路径和能力不扩展。

本 PR 不修改 PA 的响应/委派规则，不重建会话，不改历史、工作区、工具权限，
不发版或部署，不为旧会话添加兼容迁移。

## 验证和性能

回归覆盖 main/worker 角色快照在工作区越界和 runtime 读取异常时保持 present，
分别验证首次和下一轮；大文件回归检查跨来源仍共用一个预算并保留截断顺序。
现有测试覆盖角色读/模板错误、fallback、流式与历史 Context 生命周期；Go 的
`TestUpgradedRolePreservesMessagePrefixAtProviderBoundary` 验证说明出现在
HTTP provider 请求，以及下一轮追加和压缩后的前缀保留。

macOS Python 3.12、本地三份各约 2.8 KB 说明，预热 10 次后连续装配 100 次：

| 指标 | 最新 main | 修改后 |
|---|---:|---:|
| 装配中位数 | 1.249 ms | 1.453 ms |
| 装配 P95 | 1.337 ms | 1.547 ms |
| event loop 最大调度间隔 | 0.914 ms | 0.397 ms |

增加一次 host 读取调度，没有新增容器往返或串行网络等待；本机装配增加约
0.2 ms。这是局部 microbenchmark，不能替代生产负载验证。

部署后的剩余验收：同一 PA 主助手和 worker 的真实模型请求中核对角色全文、
首次与下一轮，以及先响应/委派/发布行为；保留原会话和数据。未执行部署或
重发用户任务，故 PR 使用 Related to #3557，部署验收完成前不关闭 issue。
