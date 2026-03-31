# LLM 启动检查设计

## 设计目标

本方案采用最小改动实现启动检查，将能力集中在核心层，避免把逻辑散落到 `server`、`tui` 或具体路由中。

## 关键调用链

当前主要启动链路如下：

1. `server` 通过 `server/src/blade_agent/server/deps.py` 创建 `Engine`
2. `tui` 通过 `tui/src/blade_agent/tui/app.py` 创建 `Engine`
3. `Engine` 基于 `EngineConfig` 生成 `LLMProfile`
4. 运行期对话通过 `core/src/blade_agent/core/llm.py` 发起实际模型调用

本次改动把“启动时检查”放在 `Engine` 初始化阶段，因此两条入口都会自动覆盖。

## 方案

### 实现位置

- 在 `core/src/blade_agent/core/llm.py` 新增 `check_llm_startup(profile)`
- 在 `core/src/blade_agent/core/engine.py` 的 `Engine.__init__()` 中创建 profile 后立即调用该检查

### 检查方式

启动时发起一次最小化的 OpenAI-compatible `chat.completions.create()` 请求：

- `model`: 使用当前 `LLMProfile.model`
- `messages`: 固定发送一条 `ping`
- `max_tokens`: `1`

检查通过只代表：

- 当前配置完整到足以发起请求
- 当前 LLM 服务在启动时可达并可正常响应

### 失败处理

如果发生以下任意情况：

- `model` 或 `api_key` 缺失
- OpenAI-compatible 客户端请求抛错

则统一抛出：

```text
LLM自检失败
```

同时在日志中保留底层异常，便于后续排查 provider、网络或凭证问题。

## 为什么放在 Engine 层

- `Engine` 是 `server` 和 `tui` 的共同入口
- 改动集中，review 成本低
- 不需要为不同 UI/服务重复接入检查逻辑
- 更符合“启动时检查”而不是“首次聊天时检查”的语义

## 测试设计

### 新增测试

- `tests/test_llm_startup_check.py`
  - 检查启动探测会发出正确的最小请求
  - 检查探测失败时会统一抛出 `LLM自检失败`
  - 检查 `Engine` 初始化失败路径

### 兼容现有测试

现有部分测试并不关心真实 LLM 可用性，因此在相关测试中通过 monkeypatch 绕过启动检查：

- `tests/test_server_frontend.py`
- `tests/test_background.py`

这样可以避免无关测试因为未配置 LLM 而被启动检查阻断。

## 风险与取舍

### 风险

- 启动时会新增一次外部网络调用
- 如果上游服务临时抖动，应用启动会直接失败

### 取舍

- 对外统一错误信息能降低上层复杂度，但会隐藏底层 provider 细节
- 底层异常仍会保留在日志中，作为排查入口
