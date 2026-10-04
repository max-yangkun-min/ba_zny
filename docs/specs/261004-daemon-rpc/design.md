# #3273 共享 daemon RPC 契约

## 所有权

`daemonrpc/` 是 Go 1.22 标准库模块，只包含常量和类型。13 个方法名由该包拥有。
ba 与 blade-cli 各用本地 require/replace；不统一两端历史 module 路径或 Go 版本。

TCPRequest/TCPFrame 使用泛型负载：发送端传结构体，接收端保留 RawMessage 或原有 any。
请求仍按行分隔，回复仍使用四字节大端长度前缀。请求 params 保留 null，避免空调用从旧 map 的 null 变成缺字段。

共享参数保留 ba 旧 map 的键序和显式 agent_access:false；共同结果保留 daemon 的编码顺序。
RuntimeScope 由共享包定义字段，daemon 以同底层类型保留原有方法；有 scope 或私有字段的参数嵌入共享结构。
`argv`、exclusive/mode/content_base64 仍留在 daemon 私有结构，不为其他方法建立共享模型。

## 保持的语义

- TCP cancel 返回 stopped，dispatch 返回 cancelled，使用不同结果类型。
- path_info 的 size 使用指针：不存在时省略，空文件仍返回 0。ba 的领域 FileInfo 保留 int64，解码时显式取值。
- 分块 offset/total_size/content_base64、写入 next_offset 使用指针，保留缺字段验证。SHA256 仅首块存在。
- write_file_chunk 返回当前 offset 的副本，不能让结果引用仍可被后续请求修改的上传状态。
- execute_command 普通结果使用共享类型；capture 命令保留原有 map（原本不返回 truncated）。
- runtime cleanup 保留 cleaned:true，普通 fence 不带 cleaned。
- timeout、错误文本、路径权限、取消等待、上传清理与 runtime fence 均保持原逻辑。

## 验证与不变量

`wire_test.go` 固定 JSON 来自 900fa70df 的旧编码，对 13 方法与额外边界逐字节比较，不从新类型生成预期。
原有 execution/tools 与 daemon 测试继续覆盖真实 TCP、桌面 HTTP 适配、文件读写、停止、断连、分块与 scope。
已有 Go 测试 job 增加共享包测试和路径过滤，不增加 job；local_check 同步。三个 Dockerfile 构建阶段复制共享包。
I1 的投影/历史链路未修改；I2/I3/I5/I6 保持；I4 无新增共享准备；本项独立提交与 PR，满足 I7。

## 非目标与验收边界

不改 Python 白名单和桌面桥接，不增加 fallback，不统一协议之外的业务结构。
合并前等待 #3270 并同步 main。现场沙盒/桌面端到端操作及完整镜像验收按实际完成程度记录在 PR，不用适配层测试冒充现场验证。
