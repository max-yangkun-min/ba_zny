# 应用后台引用冷读共享同次会话快照

基线470fa2f4c。chat:send在app_cli_state_lock内先reconcile_app_background_refs，冷_load_app_background_refs经_open_app_state/_session_paths反复读取同一SessionIndex。实际Engine空状态测到9SQL；外层现有runner_read_scope为1SQL，本机1.90→0.45ms。

只在磁盘读取with内进入现有只读范围。缓存命中不进入它；缓存发布、恢复标记、释放/持久化仍按原同步顺序，不移动可变缓存或增加await。同步的注册/释放/保留代际入口及async reconcile共用同一冷读。

| 验收 | 证据 |
|---|---|
| 冷读重复SQL | 实际Engine9→1，退出范围后不留会话快照 |
| 行为 | 既有AppCLI与Socket引用恢复/释放/快照/聊天定向回归，lint/类型/native |
| 容量 | preview同基线90秒、900分母前后和重复；失败阶段记录错误码，保持流程 |

升级只有代码替换，无表/文件格式变化，回退和后台引用恢复一致；Plugin Host重启、插件交替与在途请求仍沿原规则。原sandbox/daemon边界不变。本项不改模型、鉴权/连接预算、超时、版本或环境变量，不实施502方案。SQL减少不等于#2922容量达标。
