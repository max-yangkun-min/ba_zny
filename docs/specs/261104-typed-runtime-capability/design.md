# Capability 运行时业务协议强类型化

日期：2026-11-04。BSS 基线 730b6eb，BA 基线 382c238。范围是 CapabilityService 的业务入口及 BA runner 消费方，不改 #40 的 BuildService。

## 需求与不变量

- 所有 16 类运行时请求、结果、错误与流事件均由明确 protobuf message/oneof 定义；不得用 bytes、Any、Struct、Value 或 JSON 字符串包装业务对象。
- 文件内容和命令/MCP 标准输入输出属于原始内容，允许 bytes；身份、路径、命令、预算、结果状态、偏移和取消确认必须有独立字段。
- 保留首条用户/节点/容器/代次绑定、独立会话生命周期、请求 ID、多路请求、取消保留名额、慢消费者期限和断连结果不确定语义。发送后未知结果不自动重放。
- 缺少、未知或错误结果类型必须明确失败，不能丢失零偏移、空文件和缺少 exit_code 等 presence 语义。

## 设计

BSS 的 capability.proto 是协议来源；BA 的 ba/internal/runner/bsspb 镜像相同 schema，仅修改 go_package。RuntimeCall 使用 16 个请求 oneof；保留但不复用原 method/params_json 的编号和名称。RuntimeEvent 保留旧 fragment 编号/名称，新增有 request_id 的强类型 reply。reply 区分业务 result、failure、原始 output 和 MCP ready；result 再以 oneof 绑定具体方法。取消只能由 stopped=true 确认。

节点内的既有 CLI runtime.sock 是独立 JSON 协议，本期保留其实现和冻结组件来源锁。BSS 使用逐方法固定结构适配它，不能接收/透传调用方任意 JSON。请求在分发前检查已选类型和预算；响应按 pending 方法解析成固定结构，再构造 protobuf。文件/base64 在该内部边界解码，gRPC 直接传原始内容 bytes。不会把 JSON 整包放进响应分片。

请求最多 1MiB，节点内响应帧最多 8MiB，原始输出每消息最多 64KiB，成功业务结果最多 8MiB。保留现有 64 个普通请求加 4 个取消/关闭名额。BA 和 BSS 必须配套升级；不实现旧业务封装 fallback，不新增版本协商或环境变量。本次仅提 PR，不发版、部署或调整 218/249 现网。验证在 247 独立目录/容器执行；55 仅编辑和轻量静态检查，禁止压测和大规模测试。

## 覆盖面

BA runner 的执行/取消、文件分块读写、插件包上传和 MCP stdio；BSS gRPC 接收/响应转换、节点集成 fixture 和真实 CLI 链路。已有独立 FileService、ExecService、SkillService 的文件/终端内容 bytes 和 CLI file.sock/远程电脑协议不改。公共 Web/SDK 的工具结果及历史形状不改，当前改动位于其共同的 runner 传输边界。

## 验收

- 遍历 descriptor：所有 16 种方法有唯一请求/结果类型；只允许列明原始内容字段使用 bytes，无通用业务载荷。
- 请求和结果类型不匹配、缺少 required presence、超额、旧字段、未知 ID/事件不得执行或误报成功。
- 非 UTF-8 原始文件/输出、空文件和零偏移、256KiB 文件块、至少 5MiB 内容结果完整。
- 取消 stopped=true/false、64 个挂起请求仍能取消、独立会话关闭、设置 context 结束后会话仍活、MCP ready/写入/输出/关闭。
- 实际 BSS gRPC → CLI socket → 真实命令/文件/MCP；停止、断连和无重放证据。

实施状态见 [tasks.md](tasks.md)，可核验需求见 [requirements.md](requirements.md)。
