# 实施计划

- [x] 1. 创建 sandbox 模块：protocol.py（协议定义 + 结果类型）
  - 创建 `core/src/blade_agent/core/sandbox/` 目录
  - 实现 `protocol.py`：所有结果类型 dataclass + `SandboxProtocol` + `FileTransferProtocol` + `SandboxFactory` 类型别名
  - 创建 `__init__.py` 导出公开 API
  - _需求：1, 2_

- [x] 2. 实现 LocalSandbox（local.py）
  - 实现 `_resolve()` 路径解析（严格限制在 root 内 + `..` 穿越防护）
  - 实现 `execute()`：asyncio subprocess + 流式 stdout 消费 + bytes 级截断 + timeout
  - 实现 `read()`：文件读取 + MD5 checksum + offset/limit 分页
  - 实现 `write()`：自动建目录 + 覆盖写入
  - 实现 `edit()`：CRLF 归一化 + 替换第一个匹配（无 checksum 校验和唯一性检查）
  - 实现 `ls()`：os.scandir，目录在前
  - 实现 `grep()`：固定字符串/正则 + 递归搜索 + 跳过二进制
  - 实现 `glob()`：pathlib.Path.glob，返回相对路径
  - 实现 `start()` / `stop()`：LocalSandbox 均为 no-op
  - _需求：3_

- [x] 3. 实现 runner.py（LangChain 工具子进程执行器）
  - 实现 runner.py：从临时文件读 JSON 请求 → 复用 ToolLoader 导入逻辑 → 执行工具 → 结果写入 `.result.json` 文件
  - 处理 InjectedToolArg 注入
  - 处理 dict/list/float 结果序列化（兼容 _sanitize）
  - 错误处理：异常 catch → 结果文件 error + traceback
  - _需求：5_

- [x] 4. 改造内置工具走 sandbox（tools.py）
  - `make_builtin_tools()` 新增 `sandbox` 参数
  - `_coerce_sandbox()` 兼容层，始终返回 resolved 绝对路径
  - Bash 前台改为 `sandbox.execute()`，cwd 使用 `sandbox_impl.root`；后台保持 BackgroundManager
  - Read 纯文本走 `sandbox.read()`，skill-path fallback 直接文件系统读取；PDF/二进制保留工具层
  - Write 走 `sandbox.write()` + 保留 artifact 事件
  - Edit：工具层先 `sandbox.read()` 做 checksum 校验和唯一性检查，通过后调用 `sandbox.edit()`
  - `make_planning_tools()` 同步更新
  - _需求：4_

- [x] 5. 改造 RunSkillTool 走 sandbox + runner.py（tools.py）
  - `make_skill_tool_tools()` 新增 `sandbox` 参数
  - RunSkillTool_impl：写临时文件 → `sandbox.execute(sys.executable runner.py)` → 读取 `.result.json` 结果文件
  - 保留现有 progress 追踪逻辑
  - 结果文件不存在时降级处理
  - _需求：5_

- [x] 6. Engine 集成 sandbox_factory
  - Engine.__init__ 新增 `sandbox_factory` 参数
  - 实现 `_get_or_create_sandbox()` per-session 延迟创建
  - 修改工具构建方法传递 sandbox 给工具工厂
  - `delete_session()` 调用 `sandbox.stop()`
  - _需求：6_

- [x] 7. 单元测试全覆盖
  - test_sandbox_protocol.py：Protocol runtime_checkable + dataclass 构造（4 个测试）
  - test_sandbox_local.py：LocalSandbox 全方法全覆盖（39 个测试）
  - test_sandbox_runner.py：runner.py 全覆盖（7 个测试）
  - 共 50 个测试全部通过
  - _需求：1, 3, 5_

## 后续迭代（Discussion #295 结论）

- [ ] 吸收 PR #291 的 `BgProcessHandle` 方案，解耦 BackgroundManager
- [ ] 补充 Background sandbox 化的集成测试
- [ ] 远程沙盒路径传输（Issue #294）
