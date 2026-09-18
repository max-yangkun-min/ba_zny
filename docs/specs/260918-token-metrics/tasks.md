# 实施与验收

- [x] 统一缓存字段解析并验证嵌套、顶层、缺失和零值。
- [x] 流式客户端记录真实时长，历史和调用指标复用；升级 nullable 数据列。
- [x] Go 运营统计使用同样的生成速度公式并验证加权与未知样本。
- [x] 删除浏览器实时估算链路，完成事件刷新历史统计，核对两个页面。
- [ ] 运行定向 Python/Go/Web 验证，完成 PR review 与 CI。

验证记录：Python 定向 190 例通过；Go sessionconsole 通过；Web token 计数、统计 badge 和完成事件刷新定向验证通过，Web typecheck 通过。event-bridge 全文件有两个既有失败（#2797），以基线 c1c8a0cc5 的原始代码复现了相同结果。SQLite migration 旧行保留且新列 NULL，PostgreSQL 离线 DDL 核验通过（未连接真实 PG）。Python 流式热路径只增加首输出判定与首尾 monotonic 采样，100 万次 guard 本机微基准约 3 ns/chunk，无新增 IO/串行 await。生产构建（内置 Web、SDK、浏览器扩展）通过。尚未部署到用户线上环境做真实模型采样。
