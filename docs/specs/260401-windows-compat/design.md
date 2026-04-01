# 技术设计文档

## 架构概览

本次修复集中在两个关键文件，不涉及架构变更：

```
core/src/blade_agent/core/
├── tool_loader.py       ← 修复 session_dir 类型强制转换
└── executor/tools.py    ← 修复 _resolve_path 的 Windows 路径处理
```

## 问题分析与修复方案

### 问题 1：session_dir 传入 WindowsPath 导致 Pydantic 验证失败（issue #263）

**根因**：`execute_tool_with_injection` 的 `session_dir` 参数类型标注为 `str`，但 Python 不在运行时强制类型。虽然当前调用方 `tools.py:1242` 已使用 `str(sandbox_root)`，但方法签名本身缺乏防御性转换。如果未来有新的调用方忘记转换，或当前的 `str()` 因某种原因未生效（如 Python 版本差异），Pydantic 会拒绝非 `str` 类型的输入。

**修复方案**：
1. 将 `session_dir` 参数类型改为 `str | Path`，明确接受两种类型
2. 在注入时强制 `str()` 转换：`final_args["session_dir"] = str(session_dir)`

```python
# tool_loader.py - execute_tool_with_injection
async def execute_tool_with_injection(
    self, name: str, arguments: dict, *, session_dir: str | Path
) -> str:
    ...
    if "session_dir" in injected:
        final_args["session_dir"] = str(session_dir)  # 强制转换，防止 Path 对象泄入
```

### 问题 2：_resolve_path 的 lstrip("/") 不处理 Windows 绝对路径

**根因**：`_resolve_path` 在处理绝对路径时使用 `file_path.lstrip("/")`，这只移除 Unix 风格的前导 `/`。在 Windows 上，绝对路径以驱动器字母开头（如 `D:\foo`），`lstrip("/")` 无效，导致 `sandbox_root / "D:\\foo"` 生成无意义的路径。

**修复方案**：使用 `os.path.normpath` 归一化后，再用 `Path.relative_to(anchor)` 移除路径根部分。同时处理 `..` 路径穿越：

```python
# executor/tools.py - _resolve_path
def _resolve_path(file_path: str, sandbox_root: Path) -> Path:
    p = Path(os.path.normpath(file_path))
    if p.is_absolute():
        try:
            p.relative_to(sandbox_root)
            return p
        except ValueError:
            pass
        if p.exists():
            return p
        # 移除路径的根部分（兼容 Unix "/" 和 Windows "C:\"）
        relative = p.relative_to(p.anchor)
        return sandbox_root / relative
    return sandbox_root / file_path
```

**Codex Review 反馈整合**：
- ✅ 添加 `os.path.normpath` 预处理，处理 `foo\..\..\bar` 等路径穿越组合
- ⏭️ UNC 路径（`\\server\share`）和扩展路径（`\\?\C:\`）属于极端边缘场景，当前不处理，因为 LLM 生成此类路径的概率极低
- ⏭️ 不抽离 `PathResolver` 工具类——项目中只有 `_resolve_path` 一个路径解析点，抽象为类属于过度设计

## 需要修改的文件清单

| 文件 | 修改内容 |
|------|---------|
| `core/src/blade_agent/core/tool_loader.py` | `execute_tool_with_injection` 参数类型 + `str()` 强制转换 |
| `core/src/blade_agent/core/executor/tools.py` | `_resolve_path` 中 `lstrip("/")` 改为跨平台方式 |

## 排除项（误报）

以下在扫描中被标记但经验证不需要修复：

- `app.py:35-37` — 处理 HTTP URL 路径，`/` 是 HTTP 标准，不是文件系统分隔符
- `frontend_config.py:37` — 同上，FastAPI 的 `{file_path:path}` 参数传入 URL 路径
- `llm.py:461` — `session_path` 是 Helicone 跟踪路径（`/interact-0:label`），不是文件系统路径
- `skill_registry.py:438,494` — `skill_name.replace("/", "__")` 是技能 ID 命名约定（`org/skill`），不是文件系统路径
- `create_subprocess_shell()` — asyncio 已自动使用系统 shell（Unix: sh, Windows: cmd.exe），无需修改

## 测试策略

1. **单元测试**：为 `_resolve_path` 添加 Windows 风格路径的测试用例
2. **回归测试**：确保 `execute_tool_with_injection` 接受 `str` 和 `Path` 两种类型

## 安全考虑

- `_resolve_path` 的 `relative_to(sandbox_root)` 校验不受本次修改影响，sandbox 逃逸防护保持不变
