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

## 负载与结果语义

- 每个流式内容块为一个模拟 token，间隔为 `1 / --tokens-per-second` 秒；每次 LLM 请求输出 `--output-tokens` 个内容块。实际 tokenizer 可能将 ` load` 切成不同数量的 token，速率指此处的内容块频率。
- 从第一个用户轮次起，每隔 `--tool-every` 个用户轮次才会调用 Bash。选中的轮次最多连续调用 `--max-rounds` 次 Bash；其余轮次只有文本。Bash 参数为 `{"description":"模拟负载中的轻量命令","command":"true"}`，符合平台的必填字段。没有 Bash 工具定义时只返回文本。
- JSON 的 `load` 来自模拟服务 `/status`，包含实际启动参数。`machine` 是压测端机器；`resource_samples` 由 `--server-pid` 指向的进程提供，`container_samples` 由 Docker 提供。测量窗口内开始的每轮对话各记录一个首事件和首内容 token 延迟样本，保存在 worker 的 `first_event_samples_ms`、`first_token_samples_ms` 中，并全部计入汇总。`first_token_ms` 是从发起聊天到 SDK 收到首个 `llm:content:delta` 的时间；`first_token_extra_ms` 减去模拟服务预期的首块间隔。两项包含平台和网络延迟，不等于纯模型延迟。
- `window_complete` 表示测量窗口结束，可能有仍在执行的聊天被取消；`chats_completed` 单独记录完整结束的聊天。`worker_status_counts`、`chats_started`、`chats_completed` 与每个 worker 的 `error` 用于检查完成情况。结果不是通过门槛。

本机快速检查可用 `--concurrency 2 --idle-ratio 0.5 --warmup-secs 0 --measure-secs 15`。box 上的正式基线结果由运行者写入 `docs/specs/260929-agent-runtime-split/`。
