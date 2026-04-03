# 沙盒改造代码审查结论

## 已修复问题

### 1. 路径越界漏洞

- 文件：`core/src/blade_agent/core/sandbox/local.py`
- 问题：`LocalSandbox._resolve()` 对“沙箱外且已存在的绝对路径”直接放行，会让 `Read`、`Write`、`Edit`、`ls`、`grep`、`glob` 越过 session workspace 访问宿主文件。
- 修复：绝对路径只有在位于 `sandbox_root` 内时才允许直接使用；沙箱外已存在路径现在会抛出 `ValueError`，不再越界访问。

### 2. 技能工具执行解释器不一致

- 文件：`core/src/blade_agent/core/executor/tools.py`
- 问题：`RunSkillTool` 通过 shell 固定执行 `python runner.py`，可能落到系统 Python，绕过当前 `uv`/虚拟环境，导致技能依赖缺失或版本不一致。
- 修复：改为使用 `sys.executable` 启动 `runner.py`，保证与当前 Engine 进程使用同一解释器。

### 3. 规划模式退出绕过沙盒抽象

- 文件：`core/src/blade_agent/core/engine.py`
- 问题：`exit_planning_mode()` 仍直接从宿主文件系统读取 `PLAN.yaml`，没有复用新引入的 sandbox 接口，和本次沙盒化改造不一致。
- 修复：改为通过 session 对应的 `sandbox.read("PLAN.yaml")` 读取规划文件。

## 审查结果

- Bug：已修复 2 处实质性逻辑/兼容问题。
- 安全：已修复 1 处路径越界漏洞。
- 性能：本次 diff 未发现需要额外修复的明显性能回归。
- 兼容性：关键执行路径已补齐对当前解释器与 sandbox 抽象的一致性。

## 验证

已执行：

```bash
uv run pytest tests/test_sandbox_local.py tests/test_sandbox_runner.py tests/test_sandbox_protocol.py tests/test_windows_compat.py tests/test_planning_mode.py
```

结果：`83 passed`
