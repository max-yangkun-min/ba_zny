# #3273 实施记录

- [x] 冻结旧 JSON，并建立标准库共享模块。
- [x] 接入 ba 与 daemon，保留私有参数、校验和传输差异。
- [x] 接入 go.work、独立模块构建、Docker 和现有 CI/local_check。
- [x] 验证共享包金样、execution/tools、daemon 定向测试。
- [x] #3270 已合并，完成 main 同步与定向复验；最终 CI/review 和 squash merge 证据见 PR #3282。

现场操作、Docker 和跨平台验证证据以 PR 正文为准。
