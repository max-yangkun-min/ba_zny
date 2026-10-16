# 工具输入修复的边界

这里处理模型生成的工具参数偏差；返回消息的结构问题属于
[response patches](../../../../../../core/src/blade_agent/core/runtime/response_patches/README.md)，
模型能力与请求配置属于 [LLM compat](../../llm/compat.py)。

修复以可验证的信息为依据。例如中英文路径空格修复通过磁盘上的候选路径确认结果，
原路径有效时保留原路径。具体判定见
[qwen_35_cjk_path_spacing.py](qwen_35_cjk_path_spacing.py)。

路径修复通过存在性检查确认候选，工具执行由运行时负责。

新增修复先写独立实现，再在 [registry.py](registry.py) 注册。函数签名、匹配规则和当前
模型配置以该文件为准。
