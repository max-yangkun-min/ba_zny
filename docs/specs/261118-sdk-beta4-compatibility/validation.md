# 验证记录

2026-11-18，基线ae014afd6；本地macOS arm64、Go1.26.3、CPython3.12.13。证据属于本期实现，不替代上线验收。

| 检查 | 结果与范围 |
|---|---|
| Go Socket网关和runnerstream | 79 passed；raw/log输出、真实WebSocket序列化、ACL/订阅及原delivery回归。后续ACK位置小修定点5项通过 |
| Go会话查询和server完整包 | 1666 passed；涵盖Reader/List/Count/Search与HTTP响应/旧字段过滤 |
| Python创建路由 | 35 passed；等价映射、冲突/未知字段/退役环境拒绝、日志量级 |
| Python已有会话路由 | 48 passed |
| Python订阅入口和SDK R5 | 64 passed；single/batch缺省raw和显式log，游标与run ID终态/停止 |
| TS相关SDK回归 | 188 passed / 5文件；日志游标、AgentSession、hub、headless生命周期/stop ACK |
| 类型/公开API/静态检查 | socket类型生成、agent-client typecheck、public API check、Python ruff、diff check通过 |
| Cython正式编译形态 | 五个改动Python服务模块加生产native bootstrap编译、加载；旧创建参数/退役值拒绝与raw/log校验执行通过。临时产物已清理 |
| 真实SDK网络消费 | 真实Go Gateway和Socket.IO，beta.4 Python、已发布beta.94 Python、当前显式log Python、beta.4 JS headless均收到本次结果；四会话各接纳一条输入，JS未误取重放的历史结果。执行接纳和runner记录是本地fixture，不能称真实runner/BSS端到端 |
| 独立审查 | 未发现阻断级问题；首token统计ACK落点P2已小修并回归 |

## 未验证及发布注意

- PostgreSQL未实测：本机没有可用Docker daemon或postgres工具，未用生产执行测试。新增过滤仅使用现有bind及通用比较/NULL/OR，静态审查不等于PG运行验收。
- 没有真实模型/工具/BSS/PA完整执行和故障恢复验证；没有Windows实机或原生验证。禁止将以上局部结果拼成全链路验收通过。
- 已发布beta.94也请求raw，兼容投影可供其基本消费，但日志序列/增量去重和续传保证会降级。当前修订SDK显式log保留新路径；相应SDK和服务需配套交付。
- 旧native/daemon、非空退役primary-skill、无等价模板及新SDK源码API迁移不在“透明兼容”范围内，保留明确错误。
- 本期只提交实现和验证，不发版、不部署、不自动合并。生产升级暂停决定不变。

主任务的原始审计、真实旧SDK脚本与结果、编译日志保存在项目 `investigation/sdk-compat-20261118/`；其中网络fixture不含真实凭据/用户正文。
