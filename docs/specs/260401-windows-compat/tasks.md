# 实施计划

- [x] 1. 修复 `execute_tool_with_injection` 的 session_dir 类型处理
  - 参数类型从 `str` 改为 `str | Path`
  - 注入时添加 `str()` 强制转换
  - 添加 `Path` import
  - _需求：需求 1_

- [x] 2. 修复 `_resolve_path` 的跨平台路径处理
  - `lstrip("/")` 替换为 `Path.relative_to(anchor)`
  - 添加 `os.path.normpath` 预处理
  - 添加 `os` import（如缺失）
  - _需求：需求 2_

- [x] 3. 添加单元测试
  - 测试 `execute_tool_with_injection` 接受 `Path` 对象
  - 测试 `_resolve_path` 处理 Windows 风格绝对路径
  - _需求：需求 1, 2_
