# 实施与验收

- [x] PA 声明 steer；SDK 持久化并传递发送意图；Python schema 接收同一字段。
- [x] BA 自动投递 steer、允许已保存消息立即补充；初次与重试共用命令构造。
- [x] runner 将附加资料交给标准 Context projector，保留消息元数据和恢复所需资料。
- [x] 完成相关回归与资料/工具让路验证，记录结果。
- [ ] 提交整体 PR，关联 Closes #3849，处理 CI 和 review。

## 验证证据

- SDK 全套：674 通过、2 跳过；PA 全套：159 通过；SDK 与 PA typecheck 通过。
- Go `host/chatqueue`、`server`、`runner`、`runner/loop`、`runner/serverapi` 全套通过；相同包 go vet 通过。
- `TestSteerYieldsAnyToolAndDeliversLateResult` 验证 Bash、Edit、lazy tool、子任务和批量调用尚未完成时，模型已收到正文与资料。
- `TestSteerAttachmentsSurviveForcedCompaction` 验证压缩后模型仍收到新资料；命令去重与 dispatcher 恢复测试保留同一消息身份。
- Python `tests/test_runner_input.py` 通过；schema ruff 通过；生成 Socket.IO 类型与再次生成结果一致。
- Python 只新增 schema 字段，未新增协程路径、IO 或计算；Go 承担 steer 分发与 Context 投影。
- 未部署 preview，未重发原业务消息；真实远端端到端验收留待发版部署。
