# 执行引擎对照

本目录是隔离的调研模块，不参与 BA 编译，也不把 Goja 加入产品依赖。固定 Goja 版本；Node 使用目标沙盒中的版本，TypeScript 使用产品已安装的编译器。

```sh
GOWORK=off GOPROXY=https://goproxy.cn,direct go mod tidy
GOWORK=off go run . -node /path/to/node -compiler /path/to/typescript/lib/typescript.js
```

相同的 10,000 行 JSON 数据、Promise 工具桥接和筛选聚合程序分别运行五次，输出每次耗时及结果。Node 另测官方 strict 检查及转译，不把 Goja 的执行能力当作类型检查能力。Node 子进程总用时包含其整个基准与三次检查，不能直接拿它与 Goja 单次计算耗时比较。

这是进程内桥接基准，不包含 RPC、网络、依赖安装或 Python；真实链路另运行 `TestCodeModeDockerPython`。结果用于解释执行引擎与检查器的独立选型，不替代功能、安全及取消验收。微基准不声明某引擎普遍更快。

## JSON 与文件成本拆分

```sh
node transport-breakdown.mjs --python python3 --samples 30 --warmup 5
```

脚本仅使用 Node/Python 标准库，不增加产品依赖。`--python` 指定 Python 可执行文件；`--temp-dir` 可指定可写临时目录。使用与真实沙盒测试相同的 10,000 行受控数据，分别测量 JSON/JSONL 编解码、UTF-8 转换、筛选计算、结果编码、文件读写以及带文件 fsync 的写入。每次计时后校验结果；跨语言校验输入 SHA-256 和完整筛选结果。保存全部原始样本、中位数与 P95，临时文件在 finally 中清理。

文件测量为预热后的 OS 页缓存，包含打开/关闭，不等于冷盘性能；fsync 不包含父目录同步。JSONL 按行解码与普通 JSON 整体解码成本不同。进程启动、MCP/Pydantic 校验、RPC、沙盒和模型耗时不在本微基准内，不把各项相加推算真实链路延迟或文件模式的加速倍数。

2026-10-19 在 dev16 同款沙盒镜像、禁网临时容器中运行，证据见 [完整原始测量](../../../specs/261016-code-mode/evidence/transport-breakdown-dev16-20261019.json)。Node v24.20.0、Python 3.12.14；脚本只读挂载，数据在容器可写层，结束自动删除容器。此前真实 MCP 总耗时保留在原验收记录中，两者测量边界不同。
