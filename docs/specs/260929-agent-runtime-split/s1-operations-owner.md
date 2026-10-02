# S1 运营分析准备阶段

box 的真实公开 trigger 在 `SessionManager.create_session` 写 Go 历史时，因仍处于 Python event loop 而被同步传输守卫拒绝。不是模型失败，也不能算 owner 预期失败验收。

修复将该 owner 的同步准备作为一个线程单元：临时目录、provider 注册、SQL 选材、素材准备、历史会话创建、模型身份检查、validator 与提示词加载。复用已有 cancellation-safe I/O helper；取消必须等准备线程停止写入后，才结算与清理临时资源。聊天仍走原异步 runner 通道，没有新增业务状态或 Python agent loop。

验证使用实际 `RunnerInternalClient.request_sync` 的事件循环守卫与隔离 HTTP transport 复现原错误；另检查全部准备/删除入口不在主 loop，并用事件栅栏验证取消期间 loop 可响应、未开始模型请求、准备完成后无残留目录。保留原成功、超时已提交结果、过期结果拒绝、身份缺失及失败事件入库回归。

资源收尾现由 [非交互运行取消与收尾所有权](s1-owned-run-cancellation.md) 的 terminal-gated continuation 统一持有：只有同一运行的持久终态或明确未投递证据，才允许 SQL 结算与后续清理。取消只结束有界调用方等待；容器或文件删除失败保留会话身份重试，不再用嵌套 finally 提前删掉恢复依据。

## 跨 worker 的临时执行环境

独立两个 Engine 共享会话数据库的回归复现：运营 owner 注册的 provider 只在本进程内；Go 的 run-spec 回调由另一个 HTTP worker 处理时，原实现会重建为用户持久沙盒。该沙盒只挂载用户 Home，不含 `.operations-analytics/<session_id>`，因此模型的分析工作目录与实际挂载不一致。box 的 Bash ENOENT 现场尚未保留执行时容器/cwd，不把这个独立复现直接当成 box 根因已确认。

修复沿用已有 headless-validator 文件和确定性临时容器名：仅 headless、保留会话 ID、完全一致且无软链接的批次路径与 validator 描述共同成立时，普通 provider factory 才重建临时 provider。冷 worker 读取已有 binding，不启动容器；采用或清理容器前核对完整会话/type/非持久标签、确定性名字、工作区和 Home 可写挂载。owner 在 cancellation-safe 清理序列中显式停止原 provider，发现其他 worker 创建的同批容器；并发重复移除的 NotFound 视作已清理。普通持久和 native/daemon 路由不变，没有新表、状态机、路由粘滞或控制服务。

验证覆盖实际独立 Engine → run-spec、无缓存 binding、非法/缺失标记及软链接、错误容器标签/名字/挂载拒绝、并发重复收尾和取消等待；另以 daemon 生产 TCP handler（内存连接）执行真实 Bash 写入 Unicode YAML，明确不等于 Docker 或部署端到端验收。旧 HEAD 的同一回归失败，新实现通过。

启动清理与在线清理现在共用 Go writer 保护的删除回调：冷 Engine 按现有 validator 与确定性容器身份重建临时 provider，确认容器清理、移除输出后才删除会话元数据。未结算 waiter 保留给终态观察者；结算后进程中断留下的会话可在启动时继续幂等清理。

同一回归又验证出 BgBash 的路径契约：临时 provider 实际挂载 `<批次>/.agent/bg_tasks` 到 `/var/blade/bg`，但旧 RunSpec 使用普通用户 Home 的 bg_logs 路径。正式 run-spec 现在在取得选中 provider 的 binding 后，直接取其已有 background host/container root；没有另设运营特例路径。实际容器构造参数验证临时、普通持久和 Home volume 三种布局，真实生产后台 wrapper 写入 YAML、日志和 result.json 后由 BgStore 读取成功。测试用宿主路径重现挂载映射，不冒充真实 Docker 验收。
