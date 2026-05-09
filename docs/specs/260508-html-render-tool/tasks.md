# 实施计划

- [x] 1. 编写需求文档
  - 创建 `docs/specs/260508-html-render-tool/requirements.md`
  - 使用 EARS 描述工具暴露、参数校验、Tailwind 注入和 bridge 能力
  - _需求：需求 1, 需求 2, 需求 3_

- [x] 2. 编写技术设计文档
  - 创建 `docs/specs/260508-html-render-tool/design.md`
  - 明确配置、工具协议、HTML 包装、mode 限制和测试策略
  - _需求：需求 1, 需求 2, 需求 3_

- [x] 3. 实现 `RenderHtml` 工具
  - 修改 `host/src/blade_agent/host/tool_host/builtin.py`
  - 增加参数校验、HTML 大小限制、Tailwind CDN 注入和 `_meta.ui.resourceHTML` 返回
  - _需求：需求 1, 需求 2, 需求 3_

- [x] 4. 增加配置注入
  - 修改 `host/src/blade_agent/host/llm/config.py`
  - 修改 `host/src/blade_agent/host/engine.py`
  - _需求：需求 1_

- [x] 5. 编写测试
  - 新增 `tests/test_html_render_tool.py`
  - 覆盖工具注册、返回格式、参数校验和环境变量配置
  - _需求：需求 1, 需求 2_

- [x] 6. 验证并提交
  - 运行相关 pytest 和 ruff
  - 按项目规范提交 git commit
  - _需求：需求 1, 需求 2, 需求 3_
