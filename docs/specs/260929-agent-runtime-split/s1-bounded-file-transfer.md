# S1 文件字节传输修复

## 问题与本期边界

基线为 `57263ecfe4135e71e6d80c7bb761c8fdb5988425`。已用完整 5,454 项 Git 跟踪文件清单（含 3 个符号链接及可执行位）的规范化 SHA256 核验云端源码；没有混入 PDF 分支。

正式 runner 把完整文件装入一个 JSON/base64 请求或响应，而传输边界与工具行为不一致：

- sandbox TCP 请求最多 1 MiB，约 768 KiB 的原始文件已经触顶。实测 800 KiB CSV 的 Read 成功，微小 Edit 中断；同样大小的 Write 中断且不创建文件。
- TCP 响应和 runner 的 desktop HTTP 响应最多 8 MiB，6 MiB 原始文件加上 base64/JSON 外壳就超过限制。
- Edit 另复用二进制预览的 20 MiB 读取上限，与已经恢复的文本分页读取不一致。

本次只修复文件字节传输。工具层仍负责完整文本 MD5、替换、PLAN.yaml 与技能校验、元数据和 artifact；执行端仍负责路径、文件 I/O 与标签。不迁移 Edit 算法，不提高控制消息上限，不引入后台传输任务、数据库、协议版本协商、能力 fallback、自动重试未知提交或通用状态框架。

## 不变量

1. 每个传输请求/响应只包含一个有界字节块，不能让全文再次落入单个 JSON 消息。
2. 完整候选校验通过才开始上传；完整字节数和 SHA256 校验通过才接触目标文件。
3. 目标路径、root、agent_access、标签和 runtime scope 在开始时固定；后续句柄不能换目标或跨 owner 使用。
4. 最终提交复用原写文件规则。普通 agent-access 写入继续跟随符号链接、保留硬链接/inode 行为；规划写入继续使用 confined 路径解析并拒绝最终符号链接。不得用简单 rename 覆盖目标来替换这些语义。
5. 上传中止仅清理临时文件，不是已提交写入的回滚。提交结果未知时不重试，不生成成功事件。

## 读取：复用已有通用分块形状

从 PR3231 明确抽取 `read_file_chunk` 与 `FileStream` 的通用传输部分及测试，不包含 PDF 转换、页码或图片行为。单块最多 256 KiB，第一块返回全文原始字节 SHA256、长度和纳秒修改时间；后续块带 offset 和已知文件信息，接收方最终核验完整 SHA256。每次请求只持有当次文件描述符，没有远端读取句柄或后台任务。

Edit 使用该通用字节流读取完整源文件。原 `readBytes` 的二进制/预览上限不变；模型看到的文本仍使用 `ReadText` 有界页面，不能通过页面重建被截断的原始字节。

原始字节 SHA256 仅用于传输完整性。工具 checksum 继续对 UTF-8 errors=replace 解码后的全文计算 MD5；随后才按原顺序规范化 CRLF 并执行 edits。不能把两种校验和混用。

## 写入：单一有界路径

runner 的普通 WriteFile 和规划 WriteWorkspaceFile 全部走同一上传 helper，小文件也不走另一条 runner 分支。daemon 现有 `write_file` 仍供其他既有调用方使用；新提交和旧写入共享目标检查与实际写入逻辑。

| 操作 | 参数与结果 | 作用 |
| --- | --- | --- |
| begin_file_write | 原 path/root/agent_access/tags、size、sha256 → write_id | 建立 owner 私有的 0600 临时文件，不接触目标 |
| write_file_chunk | write_id、精确 offset、最多 256 KiB content_base64 → next_offset | 串行接收；拒绝错位、重复、超长、错 owner |
| commit_file_write | write_id → written=true | 核对完整长度与 SHA256，再按原路径/runtime 规则一次本地写入 |
| abort_file_write | write_id → aborted=true | 清理尚未提交的上传；不存在/已结束 ID 只确认清理，不回滚 |

未知 ID 的 abort 可重复；已知但不属于调用方的 ID 必须拒绝。其他操作没有断点续传或自动重试契约。空文件只需要 begin 和 commit。

### 所有权和结束条件

- 活跃上传仅存于现有 daemon Server 的瞬态 map。句柄绑定 TCP/Unix/WebSocket 连接 owner，以及已有的 runtime session/generation。
- owner 必须由实际传输连接提供，不能信任线上可填写的 owner 字段。WebSocket 请求和响应保留捕获的连接，不能借重连把旧请求变成新 owner。
- 正常提交、显式 abort、连接关闭、daemon shutdown 或 5 分钟无有效块活动均清理待提交临时文件。每 owner 最多 64 个、每 daemon 最多 256 个活跃上传；没有新增单文件字节上限。
- runner 在取消/失败后使用新的短清理 context 发送 abort，保留原错误。不能重发可能已经落盘的 commit；错误响应或 ACK 丢失不代表未写入。
- 开始本地提交后，断连清理不能关闭其文件描述符；shutdown 等待该本地写入结束。只做必要的本地生命周期管理，不保存成功回执或恢复日志。
- 临时目录只由当前 Server 管理。不做跨进程临时文件扫描/删除；进程崩溃遗留文件依赖系统临时目录清理，明确保留此限制。

### I/O 与取消语义

完整 spool 到目标的最终写入继续采用原 open/truncate 写入规则，不承诺崩溃原子替换。目标 I/O 本身失败仍可能留下部分本地写入，这是既有 os.WriteFile 的语义；传输中断发生在 commit 前则不触碰目标。

Write 的 sandbox 标签默认值和正规化、Edit 不写标签、native 不发送标签、文件权限及 exclusive 行为继续复用原实现。规划模式的最终 parent/symlink 检查在实际提交端执行。Windows 使用同一 Go 文件 I/O，不新增 PowerShell/Python 文本替换路径。

## 性能与明确限制

分块解决单条控制消息大小和传输缓冲；它不把 Edit 变成常量内存算法。runner 仍完整缓冲源文本、解码、规范化、生成候选并校验，内存和替换复制成本为 O(N)。Write 输入本身也是完整字符串。本实现的最终提交复用 reader 写入，不把完整 spool 读回内存；执行端该复制步骤的 Go 缓冲有界，但不能据此宣称整个工具常量内存。

每个方向约需要 `ceil(N / 256 KiB)` 次块请求。读取先在执行端扫全文计算 SHA256，再传输并在 runner 再次核验；Edit 还需传回完整候选。小改大文件仍有全文网络与磁盘成本。读流有已有 120 秒总期限，写入保留调用 context 和 5 分钟空闲清理。文件极大、慢磁盘、网络慢或内存不足仍可能失败，不承诺无限文件支持。

本地真实 TCP 测量：1 / 21 / 100 MiB 文件的微小 Edit 分别约 0.085 / 1.65 / 8.88 秒；runner 累计分配约 18.3 / 369 / 1,763.5 MB。100 MiB 操作后 Go HeapSys 为 729,088,000 bytes，这是已保留堆空间，不是峰值存活内存或进程 RSS。该结果只说明本地测试成本，不能当作生产延迟或容量保证。

## 发布配套

新的 runner 与带新文件 RPC 的 sandbox blade daemon 必须配套发布；native desktop daemon 也须更新才能使用新传输。旧 daemon 返回明确 unknown method 错误，不增加版本 gate、握手协商或退回不安全的大消息。说明不能把“部署新 runner”单独当作完成修复。此次没有操作生产部署、用户电脑或 GitHub 发布。

## 验证要求

- 真实 Dispatcher → execution adapter → daemon TCP：800 KiB、6 MiB、超过 20 MiB 的 Read→微小 Edit 与 Write；验证全文、校验和及最大消息大小。
- 块边界 ±1、空文件、跨块 UTF-8/CRLF、无效 UTF-8、同大小源替换、缺失/截断/无效 base64、长度与 SHA 错误。
- 旧 expected_checksum、零/多匹配、连续 edits、all=true、无效计划/技能均零写入；既有共享语义样例继续通过。
- 错 owner/generation、重复/跳过 offset、取消、连接关闭、空闲清理、提交 ACK 丢失、不发成功 metadata/artifact。
- 规划 root/parent/final symlink、普通 symlink/hardlink、mode/tags/xattr、sandbox canonical 与 native lexical 路径；Windows 原生行为必须由 Windows CI 验证，交叉编译不是执行验证。
- 报告实际耗时/内存、调用次数、仍未执行的集成范围；不能把定向通过写成 monorepo 或线上全绿。
