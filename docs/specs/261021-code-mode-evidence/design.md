# Code Mode 部分完成证据保留（#3786）

基线：`de7035419`。承接 [Code Mode 设计](../261016-code-mode/design-revision.md)，修复 #3783 合并后发现的引用缺口。

## 不变量

- 成功完成的嵌套调用有独立事实效力；后续程序失败、取消或停止未确认不能抹掉它的引用证据。
- 普通失败、取消或未确认工具不能凭自身返回的 Evidence 获得引用。程序错误/取消状态不因证据保留而变为成功。
- Go、SDK 的流式和历史投影消费同一份受信证据，不从工具输出 JSON 猜测证据；root/child 共享引用编号，恢复后继续编号。

## 实现

ToolResult 新增内部 CompletedEvidence 列表，只承载已经成功完成的嵌套调用。普通 Evidence 的既有成功条件不变；Code Mode 按实际 completed 调用记录从逐调用证据中提取 CompletedEvidence，不聚合失败调用。该内部字段不成为新公开协议字段，仍由 attachEvidence 生成既有 `_evidence` 与模型 `_runtime_content`。

attachEvidence 在整体失败/取消时仍收取 CompletedEvidence。hooks 和 root 收尾替换错误结果时保留它；child 在取消或停止未确认时先保存该调用的结果及证据，再结束循环。取消后的 child 写入与事件发布使用有界收尾 context，避免历史落盘但实时发布被取消。

投影层信任 runner 已筛选的协议 evidence 字段，在 done/error 两类终态保留；失败的普通工具由 runner 不产生该字段。Go 投影和共享 agent-client 同时更新，因此内置 Web、扩展、嵌入式 SDK 沿用同一语义。共享 React 的引用入口与历史分页的同轮证据保留同步放开 error 终态，避免已保存的引用仍不可点击或被分页截掉。Python SDK 仅消费服务端投影，不新增独立过滤。

## 验证

- Code Mode 部分成功的证据筛选：成功、工具失败、取消和停止未确认的调用记录。
- 真实取消 context 下 root/child 的历史、模型引用与事件证据保留；恢复后编号不冲突。
- 普通失败工具无引用；不接受输出 JSON 伪造引用。
- Go 与 SDK 的流式/历史投影均保留错误终态的受信快照，同时保留 error 状态。

不修改执行引擎、MCP 协议、引用 UI、数据库或环境变量；不做旧历史回填。

## 本地验收记录

- `go test ./internal/runner/loop ./internal/runner/tools ./internal/host/projections` 与对应 `go vet` 通过。
- 上述三包针对 Evidence / StopRun 的 `-race` 回归通过；child 的错误、确认停止与停止未确认均验证历史和 Redis 事件。
- `go test ./internal/server -run TestTurnsRetainsPluginEvidenceAcrossPageBoundary` 通过。
- agent-client 全量 672 项通过，agent-react 全量 822 项通过；两包 typecheck 与 workspace lint 通过（仅既有警告）。
- 本次没有运行 Docker/真实模型浏览器验收；执行引擎没有改动，证据筛选和消费链使用上述回归验证。
