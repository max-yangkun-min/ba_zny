# Tool Input Patches

这个目录统一管理"模型生成的工具调用参数有模型特异性问题"时的修复逻辑。

## 什么时候放在这里

当模型传给工具的参数存在可预测的、可安全修复的问题时，放在这里。

典型例子：

- 模型在中英文混合路径中插入多余空格（`我的 china` → `我的china`）。
- 模型对某类工具参数有固定的格式偏差。

**不要在这里处理：**

- LLM 返回结构问题（tool_calls 缺失、XML 格式等）→ 放 `core/runtime/response_patches/`
- 模型能力配置（thinking 开关、图片能力等）→ 放 `host/llm/compat.py`

## 当前 patch

`qwen_35_cjk_path_spacing.py`

修复 `qwen3.5` 系列在 Bash 命令中对中英文混合路径插入多余空格的问题：

```
# 模型生成
ls -la "/root/项目/我的 china2026 北京 6 月的回忆/"

# 修复后
ls -la "/root/项目/我的china2026北京6月的回忆/"
```

安全策略：
- 只修复含 `/` 的引号字符串（路径特征）
- 只去除 CJK↔Latin/数字 之间的空格，不动 Latin↔Latin 或 CJK↔CJK 之间的空格
- **只有当修复后路径在磁盘上存在、且原始路径不存在时才替换**，不会误伤真正带空格的路径

## 如何新增 patch

1. 在本目录新增一个独立文件，例如 `some_model_bad_args.py`。
2. 实现 patch 函数。当前支持 Bash 命令 patch，签名为：

```python
def patch_xxx(command: str, cwd: str | None) -> str:
    ...
```

- 输入输出都是 bash command 字符串。
- 不需要修改时直接返回原 `command`。
- 禁止在 patch 中执行命令、发事件或做 I/O（`os.path.exists` 用于路径校验除外）。

3. 在 `registry.py` 中注册：

```python
PATCH_FUNCTIONS: dict[str, BashPatch] = {
    "some_model_bad_args": patch_xxx,
}
```

4. 在 `MODEL_BASH_PATCH_CONFIG` 中声明模型名和 patch：

```python
{
    "description": "说明这个模型的异常行为",
    "models": ["some-model"],
    "patch": "some_model_bad_args",
}
```

`models` 使用小写包含匹配：真实模型名转成小写后，只要包含配置中的任意字符串就会命中。例如模型名 `qwen3.5/proxy` 会命中 `qwen3.5`。
