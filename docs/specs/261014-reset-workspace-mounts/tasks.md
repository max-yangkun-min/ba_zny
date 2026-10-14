# 实施与验收

- [x] 收口目录清理，保留嵌套挂载和软链接目标。
- [x] 覆盖重置及匿名环境删除调用链，保持后台线程执行。
- [x] 补充真实 bind mount 和 Engine 重置回归。
- [x] 核验并记录保留数据的旧容器恢复路径。
- [x] 执行相关验证：88 passed、1 skipped（macOS 不适用 Linux 挂载表解析单测）；真实 bind mount 用例已运行通过，ruff 和 diff 检查通过。
