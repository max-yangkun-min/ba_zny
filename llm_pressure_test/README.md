# 容量观测工具

本目录只用于压测，不参与产品运行。模拟服务按启动参数稳定输出；`hit_service.py` 从 `/status` 读取实际负载参数并写入结果。

## 运行

1. 启动模拟 LLM。平台在 Docker 容器中运行时，使用 `--host 0.0.0.0`，并在平台模型配置中填入容器可访问的宿主机地址（如 `http://host.docker.internal:8031/v1`）。本机直连可用 `127.0.0.1`。

   ```bash
   uv run python llm_pressure_test/mock_llm.py \
     --host 0.0.0.0 --port 8031 \
     --tokens-per-second 20 --output-tokens 40 \
     --tool-every 1 --max-rounds 20
   ```

2. 将平台模型的 OpenAI 兼容 Base URL 设为 `http://<模拟服务地址>:8031/v1`，模型 ID 设为 `mock-tool-call-writer`。本地开发可用已有的 `.env` 配置项 `BASE_URL` 和 `MODEL_ID`，再运行 `./start_server.sh`。确认平台的 `/api/health` 可访问，且平台容器能访问模拟服务。模拟服务的 `/v1/models` 可用于检查地址。

3. 运行压测。`--concurrency` 包括空闲与活跃会话，`--idle-ratio 0.3` 表示约 30% 的会话只保持 Socket.IO 订阅。活跃会话在整个窗口内持续发起新聊天。正式基线建议分别用 50 与 300 个会话、`--measure-secs 1800` 运行。

   ```bash
   uv run python llm_pressure_test/hit_service.py \
     --base-url http://127.0.0.1:8020 \
     --mock-url http://127.0.0.1:8031 \
     --model mock-tool-call-writer \
     --concurrency 50 --idle-ratio 0.3 \
     --warmup-secs 30 --measure-secs 1800 \
     --server-pid <Python-server-PID> \
     --container blade-agent \
     --output /path/to/result-50.json
   ```

   若不是内置 mock 登录，传入 `--api-key <Bearer-token>`。`--server-pid` 和可重复的 `--container` 用于采集资源；没有对应目标时省略，结果中相关样本为空。`--pyspy-svg` 可选，使用它时才要求 `py-spy` 与 macOS 上的 `sudo`。

   所有 worker 共用一个 token、同一个用户。runner 的 `--user-limit` 默认是 4，不能把启动的 worker 数当作实际同时运行的聊天数；正式观测前需确认测试部署已授权并配置足够的用户并发额度，记录实际值。`--idle-ratio 0.3` 时，50 个会话是 35 活跃 + 15 空闲，300 个会话是 210 活跃 + 90 空闲；300 个全部活跃需用 `--idle-ratio 0`。切换前后比较必须使用相同参数，不能直接改变其中一轮的额度或空闲比例。

## 负载与结果语义

- 每个流式内容块为一个模拟 token，间隔为 `1 / --tokens-per-second` 秒；每次 LLM 请求输出 `--output-tokens` 个内容块。实际 tokenizer 可能将 ` load` 切成不同数量的 token，速率指此处的内容块频率。
- 从第一个用户轮次起，每隔 `--tool-every` 个用户轮次才会调用 Bash。选中的轮次最多连续调用 `--max-rounds` 次 Bash；其余轮次只有文本。Bash 参数为 `{"description":"模拟负载中的轻量命令","command":"true"}`，符合平台的必填字段。没有 Bash 工具定义时只返回文本。
- JSON 的 `load` 来自模拟服务 `/status`，包含实际启动参数。`machine` 是压测端机器；`resource_samples` 由 `--server-pid` 指向的进程提供，`container_samples` 由 Docker 提供。测量窗口内开始的每轮对话各记录一个首事件和首内容 token 延迟样本，保存在 worker 的 `first_event_samples_ms`、`first_token_samples_ms` 中，并全部计入汇总。`first_token_ms` 是从发起聊天到 SDK 收到首个 `llm:content:delta` 的时间；`first_token_extra_ms` 减去模拟服务预期的首块间隔。两项包含平台和网络延迟，不等于纯模型延迟。
- `window_complete` 表示测量窗口结束，可能有仍在执行的聊天被取消；`chats_completed` 单独记录完整结束的聊天。`worker_status_counts`、`chats_started`、`chats_completed` 与每个 worker 的 `error` 用于检查完成情况。结果不是通过门槛。

## 运行后提取首帧投递延迟

`first_event_ms` 和 `first_token_ms` 从发起聊天计时，不是独立的事件投递延迟。worker 的 `first_token_turn_ids` 与 `first_token_samples_ms` 按下标一一对应：根据首个内容 token 的 `loop_name`，关联此前同一 loop 最近一次 `loop:turn` 的 `turn_id`，不要求内容 delta 携带 ID。映射在每轮新聊天开始时重置；缺少对应事件，或其 ID 缺失、非字符串、为空时保留 `null`，不借用其他 loop 或前一轮聊天的 ID，也不从后续 token 补猜。预热期间开始的聊天不进入这两个列表。

现有运行时另有 `first_token_delivery_ms`，覆盖每个 turn 的首帧投递及客户端 ACK 回程，不代表所有事件的单向延迟或浏览器渲染耗时。Python SDK 自动 ACK；该值不包含模型生成等待。切换前后实现的起点不同，报告须注明版本和口径：当前 Python loop 从首次输出的 `_provider_observed_monotonic_ns` 到 server 收到 ACK，使用同一进程的单调时钟；Go runner 切换后的实现从发布前写入的 `produced_at` 到 server 收到首个 owner ACK，额外经过 Redis，使用 runner/server 的墙上时钟。Go 路径需记录两端部署位置及校时条件；时钟偏差可能使结果失真，负值不保存。两条路径都在对应 turn 可持久化后保存结果。

本脚本只保存样本对应的 ID，不增加 API 采集。需要同一批样本的投递统计时，在负载窗口和现有清理结束后单独执行：

1. 从结果 JSON 的 worker 读取 `(session_id, first_token_turn_ids[i])`，保留其与 `first_token_samples_ms[i]` 的对应关系，并单独计数 `null` ID。
2. 使用同一授权身份，以低并发读取 `GET /api/sessions/{id}/turns?limit=100`，从 `turns[].turn_id` 对应到 `turns[].first_token_delivery_ms`。按 `next_before` 继续请求 `before=<cursor>`，直到目标 ID 已找到或页已读完。按 `(session_id, turn_id)` 去重，只纳入目标 ID 的有限非负数值。SDK 的 `get_history()` 调用 `/history`，该接口不返回这项投递时间。
3. 保存样本数、p50/p95、缺失 ID/turn/时间的数量以及读取失败，不能把缺失当成 0。写入是异步、尽力而为；若有缺失，可记录一个有限的等待期并只对相关 session 再读一次，仍缺失则保持缺失。完成聊天不保证时间字段已保存，不在负载窗口内轮询，也不无限等待补齐。

旧结果没有 `first_token_turn_ids`，仅凭其 JSON 无法恢复精确的首 token 样本集合；若提取这些新建会话的全部 turn，须注明包含预热，不能声称与原首 token 样本逐项对应。该观测用于 #3145/#3160 的报告，不替代 box 实测，也不构成发布门槛。

本机快速检查可用 `--concurrency 2 --idle-ratio 0.5 --warmup-secs 0 --measure-secs 15`。box 上的正式基线结果由运行者写入 `docs/specs/260929-agent-runtime-split/`。
