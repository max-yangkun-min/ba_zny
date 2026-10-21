---
name: code-mode-strategy
description: 用已发现的行情工具取得数据，通过 Python 计算后只输出筛选摘要。
---

先通过 lazy_tool_search 搜索 attach_skill，调用搜索返回的完整标识，参数 skill_path 指向本 Skill 在沙盒内的绝对目录。绑定结果会返回 screen / screen_file 的真实 codeName 和类型；它们也可通过后续 lazy_tool_search 查找。再搜索实际行情工具，阅读其 inputSchema/outputSchema 和 declaration。不要照抄示意工具名或猜测行情字段。

调用 code_mode_run，在一次程序中完成取数、数据转换、Python 筛选和 text 摘要。工具名必须使用搜索结果。示意（替换命名空间及真实取数参数）：

```ts
const market = await ba.lazytools.session_market.daily({codes: ['600000.SH']});
const result = await ba.userSkills.REPLACE_WITH_DISCOVERED_PACKAGE.screen({bars: market.bars, min_close: 10});
text({analyzed: market.bars.length, selected: result.selected});
```

类型检查失败时先按行列与参数契约修正，不自动添加 force。只有明确理解诊断并希望尝试运行时，才显式指定 force:true；真实工具校验仍然生效。没有 output schema 的返回值是 any，可直接处理，但结构尚未保证。程序不允许任何 import，force 也不能绕过；外部算法或库通过 Skill stdio MCP 调用。文件读写先发现 ba.platform.files.readFile/writeFile，使用真实搜索名称。

Python 依赖声明在 python/pyproject.toml，mcp.json 使用包内 launch.py，在沙盒内用 Python venv/pip 准备环境后启动。联网环境首次启动可安装依赖；离线环境需预热 pip 缓存、提供内网索引或预装该包的 .venv，不能依赖临时联网。依赖准备和日志都走 stderr，stdout 只用于 MCP。

大数据先保存为沙盒文件，调用 screen_file({path,min_close})；JSONL 输入每行是 {code,close}。生产使用的 Parquet/Arrow 文件可由包自行增加 pyarrow 依赖并在计算模块读取；平台原样传递路径。返回的 artifact 可用 artifact(path) 向模型展示引用。
