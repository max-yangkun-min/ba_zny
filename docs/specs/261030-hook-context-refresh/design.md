# ChatStart 后刷新 Context（#3395）

启动准备请求在 ChatStart 之前读取 Context，hook 修改 AGENTS.md 或技能文件时，旧实现只刷新系统段，本轮仍投影旧指令和技能目录。

配置了 hooks 且本轮会运行 ChatStart 时，先保存用户输入并执行 hook，允许继续后调用现有 `prepare(section=context, resume=true)`，同时取得系统段和 Context atoms，再通过原 ContextProjector 去重、写入持锁历史。模型请求从同一份历史重建；实时输出仍走历史 append 发布路径，不能把刷新结果直接拼进用户输入。刷新失败终止本轮，不用旧快照继续运行。

没有 hooks 的普通首步保持原准备次数和投影顺序。恢复、子智能体续跑不新增 ChatStart。拒绝执行的 hook 沿用原结果，不需要为不会发出的模型请求刷新 Context。沿用已有 section=context 接口，不新增配置、版本协商或 Python 同步 IO；仅 hooks 路径以一次 Context 准备替换原一次系统段刷新。

验证：实际 shell hook 写临时指令文件、改已有技能并新增技能，检查模型请求、持久历史和 Redis 实时记录均只有新快照；无 hooks 对照仍只有一次 PrepareRun。相同测试在 main 上复现旧快照。另跑 runner loop 回归覆盖拒绝、后台唤醒和恢复路径。测试使用临时文件模拟 Context 来源，未调用真实沙盒或公网模型。
