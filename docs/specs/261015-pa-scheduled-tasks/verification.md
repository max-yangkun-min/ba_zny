# 验证记录

## 已验证

- Python 默认全量串行：5928 passed / 294 skipped，403.90s；包含仓库根目录串行例外。删除相关测试后用 pytest 原生耗时采集刷新基线并 compact，6 分片并集覆盖 6222 项、另含 1 项串行，未手改耗时。
- PA 全量：51 passed，含 7 项新业务回归：0／非零／超时／启动失败分流，现有 worker 发布文字和附件、发送幂等、单次停止、用户隔离、续开、重叠与重置。文件读取使用测试替身，不能称为真实模型执行。
- Web 全量：1033 passed；Web 和 PA 生产构建通过，workspace 类型检查、全量 Ruff 与 SDK API 报告检查通过。
- Go 定向：API 用户鉴权与禁止伪造 owner、RPC 超时映射、DB revision、sessions、lazytools、runner tools/execution 通过。全量 make test lint（含 blade_dev 与 go vet）通过。
- SQLite 迁移和服务生命周期：19 passed / 1 skipped；其他后台结算与 Context/Solution 相关组合：60 passed / 34 skipped。
- 真实 BSS＋Docker：用实际 SDK 调用新 Go HTTP handler（合成认证主体），真实执行 0／3、大输出和持续输出超时；5 MB 与 yes 传输和保留均有界、退出码与 timed_out 正确。脚本与结果在 `~/large-artifacts/3626-live/`。BSS 超时 Signal 偶发 no such process 导致返回停止未确认的 error，已如实保留，未声称确认停止。
- 真实 Chrome＋本地 PA 后端／SQLite：合成账号，BA 身份查询与检查结果为测试替身；验证管理入口、按需详情、脚本折叠、执行记录、启停、删除保留历史、390px 布局。截图和脚本位于 `~/artifacts/3626-ui/`。临时 UI 服务和测试数据库已清理。

## 待补与限制

- 隔离 PostgreSQL：34 passed，包含已退役三表不再存在的实际数据库检查。
- PR CI／review 结果在关联 PR 中跟踪。
- 没有进行真实模型无人值守跑完并经远端 PA RPC 发布的端到端验证，也没有连续七天等待或停机恢复验证。沙盒执行、PA 交付业务和浏览器链路分开验证；不将其合称完整真实模型闭环。
- 不发布、不部署；本地临时 BSS／Docker 资源在验证后清理。

## 审查回归补充

- HTTP handler 验证 20 万中文字符与 20 万需 JSON 转义字符可完整执行，2 MiB 请求上限覆盖 PA 的脚本输入契约。
- 重置确认明确删除定时安排及后续触发；真实 PA 后端和 Chrome 验证先缓存安排、重置、阻断列表重新请求后再次打开面板，不会显示旧安排。复用了前述隔离 UI 环境，远端模型连接仍为 stub。生产构建通过。
- 真实 Chrome 验证展开的检查中详情在下一轮轮询自动更新为完成；统一聊天编辑入口，不再产生仅凭同名标题定位所选安排的歧义。
