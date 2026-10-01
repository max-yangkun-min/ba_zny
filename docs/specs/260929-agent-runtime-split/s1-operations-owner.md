# S1 运营分析准备阶段

box 的真实公开 trigger 在 `SessionManager.create_session` 写 Go 历史时，因仍处于 Python event loop 而被同步传输守卫拒绝。不是模型失败，也不能算 owner 预期失败验收。

修复将该 owner 的同步准备作为一个线程单元：临时目录、provider 注册、SQL 选材、素材准备、历史会话创建、模型身份检查、validator 与提示词加载。复用已有 cancellation-safe I/O helper；取消必须等准备线程停止写入后，才结算与清理临时资源。聊天仍走原异步 runner 通道，没有新增业务状态或 Python agent loop。

验证使用实际 `RunnerInternalClient.request_sync` 的事件循环守卫与隔离 HTTP transport 复现原错误；另检查全部准备/删除入口不在主 loop，并用事件栅栏验证取消期间 loop 可响应、未开始模型请求、准备完成后无残留目录。保留原成功、超时已提交结果、过期结果拒绝、身份缺失及失败事件入库回归。

资源收尾也作为一个 cancellation-safe 单元：退出 runtime、删除临时会话、移除批次文件全部结束后才传播取消，避免在单个删除步骤之后重抛而跳过剩余清理。嵌套 finally 保证删除失败仍尝试移除临时文件；已有业务异常保持原样传播，收尾异常另行记录。阶段栅栏覆盖 runtime 退出中重复取消、会话删除线程中取消，以及业务失败后的清理取消。
