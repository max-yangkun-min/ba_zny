# LLM 启动检查任务拆解

## 文档

- [x] 明确 feature 定义为“启动时自动检查 LLM 是否可用”
- [x] 编写 `requirements.md`
- [x] 编写 `design.md`
- [x] 编写 `tasks.md`
- [ ] 根据 review 意见继续收敛文档

## 调研

- [x] 确认 `Engine` 是 `server` 和 `tui` 的共同启动入口
- [x] 确认 `LLMProfile` 由 `EngineConfig` 生成
- [x] 确认运行期 LLM 调用集中在 `core/src/blade_agent/core/llm.py`

## 实现

- [x] 在 `llm.py` 中新增启动检查函数
- [x] 在 `Engine.__init__()` 中接入启动检查
- [x] 统一失败信息为 `LLM自检失败`
- [x] 保持正常对话链路不变

## 测试

- [x] 新增启动检查成功路径测试
- [x] 新增启动检查失败路径测试
- [x] 新增 app 创建失败路径测试
- [x] 为无关测试补充 monkeypatch，避免被启动检查误伤
- [x] 本地运行聚焦测试

建议命令：

```bash
uv run pytest tests/test_llm_startup_check.py tests/test_server_frontend.py tests/test_background.py::test_delete_session_stops_running_background_tasks -q
```

## GitHub 协作

- [x] 基于 `main` 创建新分支 `codex/feature/llm-startup-check`
- [ ] 推送分支并创建 PR
- [ ] 根据 review comment 逐条修复并回复验证方式

## 完成标准

- [x] 文档已补齐
- [x] 代码已实现
- [x] 聚焦测试已通过
- [ ] PR 已创建
- [ ] review comment 已处理完成
