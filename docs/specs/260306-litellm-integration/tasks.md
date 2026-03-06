# 实施计划

## 阶段 1: 基础设施

- [ ] 1. 添加 litellm 依赖
  - `core/pyproject.toml` 添加 `litellm>=1.63.0`
  - 运行 `uv sync` 验证依赖解析
  - _需求: 需求 1_

- [ ] 2. 实现 PatchRegistry 和 ProviderPatch 协议
  - 新建 `core/src/blade_agent/core/patches.py`
  - 定义 `ProviderPatch` Protocol (match / transform_request / transform_delta / transform_response)
  - 实现 `PatchRegistry` (register / apply_request / apply_delta / apply_response)
  - 编写单元测试
  - _需求: 需求 3_

- [ ] 3. 实现内置补丁
  - `VLLMReasoningPatch`: 修复 vLLM streaming reasoning 字段映射
  - `OpenRouterReasoningPatch`: 注入 `include_reasoning` 并映射响应字段
  - `StrictValidationPatch`: 移除 vLLM 不支持的 extra_body 参数
  - 编写各补丁的单元测试
  - _需求: 需求 2, 需求 3_

## 阶段 2: 核心重构

- [ ] 4. 重构 `chat_completion()` 函数
  - 将 `client: AsyncOpenAI` 参数替换为 `api_base`/`api_key`/`extra_headers`/`patch_registry`
  - 内部调用从 `client.chat.completions.create()` 切换到 `litellm.acompletion()`
  - 移除硬编码 `extra_body={"include_reasoning": True}`
  - 集成 PatchRegistry: 请求前 `apply_request`、delta 处理时 `apply_delta`、返回前 `apply_response`
  - 实现 `_resolve_model()` 函数处理 model 标识兼容性
  - 保持所有 streaming callback 接口不变
  - 保持返回值格式 (`dict[str, Any]` 含 `_reasoning`/`_usage`/`_finish_reason`) 不变
  - _需求: 需求 1, 需求 2, 需求 5_

- [ ] 5. 更新 `EngineConfig`
  - 移除 `create_client()` 方法
  - 添加 `create_patch_registry()` 方法，注册默认内置补丁
  - _需求: 需求 1_

- [ ] 6. 更新调用链
  - `engine.py`: 移除 `self._client`，改为传递 `api_base`/`api_key`/`patch_registry` 到 `agent_loop`
  - `agent_loop.py`: 函数签名从 `client: AsyncOpenAI` 改为 `api_base`/`api_key`/`extra_headers`/`patch_registry`，传递给 `chat_completion`
  - `compaction.py`: 同上签名变更
  - `executor/fork.py` 和 `make_fork_impl()`: 同上签名变更
  - `executor/tools.py` (`make_plan_tool` / `make_sync_plan_tool`): 同上签名变更
  - _需求: 需求 1, 需求 5_

## 阶段 3: Helicone & 多模态

- [ ] 7. 迁移 Helicone 集成
  - 通过 `extra_headers` 参数传递 Helicone headers 到 `litellm.acompletion()`
  - 验证 Helicone dashboard 能正确展示 session 追踪
  - _需求: 需求 6_

- [ ] 8. 验证多模态支持
  - 确认 `_sanitize_messages()` 正确处理 content 为 list (含 image_url) 的情况
  - 编写测试: 构造含 image content block 的 messages，验证 litellm 调用参数正确
  - 确认 compaction token 估算逻辑 (已有 4800 token/image) 仍正常工作
  - _需求: 需求 4_

## 阶段 4: 测试与验证

- [ ] 9. 编写集成测试
  - Mock litellm.acompletion 的 streaming 响应，验证完整的 agent_loop 流程
  - 测试 tool call streaming 解析 (增量累积 id/name/arguments)
  - 测试 reasoning delta streaming (含补丁修正场景)
  - 测试 drop_params 和参数过滤
  - _需求: 需求 1, 需求 2, 需求 5_

- [ ] 10. Lint 和回归验证
  - 运行 `uv run ruff check core/src/` 确保无 lint 错误
  - 运行 `uv run pytest` 确保所有现有测试通过
  - _需求: 所有需求_
