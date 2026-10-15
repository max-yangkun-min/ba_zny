# 冷 worker 配置读写恢复用户目录

关联 issue：#3642。

## 已验证故障

preview BA v2612.0.0-beta.25 的会话创建成功，PA 随后的配置 PATCH 持续 422，普通用户消息一直停在 PA pending。错误称四个 Solution 技能缺失，实际上它们完整保存在 Blade OS 用户 HOME 的 `.blade/runtime/<session>/skills`。配置维护回调所在 Python 进程未初始化该用户的 HOME，SessionManager 回退到 workspace/users 下的备用目录，误判快照损坏。

公网 API worker 和内部回调 worker 不是同一进程，因此仅在公网入口初始化 HOME 不足以保证内部回调正确。Redis 分配执行 worker 不能代替各进程的用户目录解析。

## 修复

在 session_configuration._owned_sandbox 完成归属、sandbox 与回放鉴权检查后，调用现有 ensure_session_user_home，再进入配置读取/写入的锁与 Solution 验证。公开 GET/PATCH、内部维护回调和提交前检查共享此边界，不复制技能，不创建备用快照，不重建会话，不改写投递结果。

这些调用均在 asyncio.to_thread 或既有同步提交线程中；成功 HOME 由 SessionManager 复用，热缓存不增加网络请求。回归用例验证真正的目录查询发生在线程池，且同一 worker 只解析一次。

## 验证与交付边界

- `uv run pytest -q -n 0 --timeout=30 tests/test_session_configuration.py`：28 passed。
- `uv run ruff check server/src/blade_agent/server/routes/session_configuration.py tests/test_session_configuration.py`：通过。
- 模拟会话技能位于云端 HOME、冷进程缓存为空，分别验证配置读取与升级，确保不会误报缺失。
- 当前受影响输入已通过 SSH 临时本地隧道、BladeClient 的正常 HOME 路径查询初始化内部回调进程的缓存；原 PA 队列自动重试，记录由 pending 变为 sent，没有改写数据库投递状态或重新提交用户输入。隧道验收后关闭。
- 该运行时恢复只对现有进程有效；永久代码仍需进入后续 BA 版本，当前没有部署新 BA。

## 本轮对话布局

悬浮头像与胶囊状态集中在顶部，渐隐背景覆盖滚过顶部的消息；首条消息留出 124px 空间。右上角保留更多与活动按钮，Debug/事件收进菜单。空对话头像与欢迎文案按共同顶部基准定位。统一中性灰，三个点使用无底色样式，不改变消息投递语义。

补充验收：`uv run pytest --run-process -q -n 0 --timeout=30 tests/test_session_configuration_public.py` 的 SDK→Go→Python 真实 HTTP 链路 1 项通过。浏览器已看到当前消息的发送提示清空、助手发布确认消息并开始执行检索；顶部头像/状态底部与首条消息之间保有间隔。
