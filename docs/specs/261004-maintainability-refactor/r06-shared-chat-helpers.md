# R06：Web 复用 SDK 纯聊天工具

关联：完成 #3246；Related to #3240。具体方案见父 BIG #3240 的 R06，代码基线为 main 5b68dc4a90c374af28b086e1271f3b572b9dfa92。

## 范围与设计

- 保留 `apps/web/src/agent/lib/chat.ts` 导入门面，8 个纯函数直接转出 SDK 现有出口。公开函数沿 `agent-client` 主入口，normalize/build/extract 与两个解析结果类型沿已有 internal 入口；不扩大公开 API。
- 保留 Web computer-command 门面，通过已有 `agent-react/internal` 导出复用 SDK 实现。该入口已有真实 Web 消费者；不另造 barrel、包出口或运行时依赖。必须验证生产首屏静态依赖闭包没有重库新增。
- SDK computer-command 只删除同步副本的过时注释，不改变可执行代码。
- Web message schema 已经转出 SDK 同一类型，因此逐消费者类型检查无需桥接或合并其它业务类型。

## 消费者与不变量

Web `agent/index.ts` 与开发聊天列表消费消息门面；电脑镜像的流式 session-effects 和历史右面板同时消费 computer 门面。SDK 内部及接入方原有出口不变。扩展直接编译 agent 源码，仍沿相同包出口解析。

实现前用 TypeScript AST printer（removeComments）逐项对拍：8 个 message helper 的完整函数体相同；computer 的 3 个导出函数与私有 result 扫描函数也相同。对应正则、成功标记、attachment/context 正则均保持原值。

保留：normalize 的数组引用身份、text 拼接/过滤顺序、preview 截断、附件上传路径优先与 100000 字符截断、context 整个 text part 匹配、图像/文件引用及顺序、首个 root 之前的 child group、子循环首次出现顺序与消息顺序。电脑判定只认命令位置的 launch；JSON 无效/缺失不抛异常；error/cancelled 为 failed，非 done 为 pending，done 缺 result 为 unknown；只凭成功标记判 succeeded，复合命令 exit_code 不作兜底，扫描深度上限不变。

## 验证

新增同一组 Web/SDK 样本覆盖消息规范化、文本/图像/文件、上传和文本附件、截断、context、子循环分组及函数引用身份。保留两端 computer 回归，并补 Web/SDK 函数引用身份断言。

已完成验证（pnpm 10.33.0，独立 worktree node_modules，共用 /workspace/shared/pnpm-store，frozen-lockfile 安装；没有改锁文件）：

- Web focused：3 文件 45 测试（chat helper 9、computer-command 14、session-effects 22）通过。
- agent-client：message-utils + chat-consistency 2 文件 99 测试通过。
- agent-react：computer-command 10 测试通过。合计 154 测试。
- Web、agent-client、agent-react typecheck 全通过；根 api:check 对 client/react/vue 三个公开面全通过；5 个改动 TS 文件定向 biome lint 通过。
- 同一 worktree/同一依赖，先恢复基线两个门面生产构建，再恢复本次代码生产构建：两次 Vite build 与首屏依赖门禁通过。
- 首屏闭包均为 101 chunks；JS 字节 4182500 → 4181885（减少 615）。源模块 1830 → 1831，唯一新增模块是共享 `agent-react/src/lib/agent-computer-command.ts`，无新增第三方重库。这里使用入口递归静态 import + HTML modulepreload，未以总 dist 代替首屏检查。
- 最终 dist 总体积 30.9 MB，40 MB 总量/7 MB 单文件门禁通过。Vite 两次均有既有 >500kB chunk 提示，没有修改分包策略或门禁。
- git diff --check 通过。

边界：本次未运行全仓测试、真实浏览器冷缓存网络验收、扩展完整构建或 pack 消费者（本项不改变包出口/产物配置）；生产静态依赖证据不宣称覆盖动态预热时机或 worker 内部模块。但本次只作现有函数转出，没有新增动态 import、预热、worker 或 CSS。

## 非目标

不处理输入历史、ChatInput/HomeInput、扩展发送、类型生成、架构入口文档、file-tree、Solution/ConnectionStatus、锁文件/依赖/CI。调试日志 API 留在 Web；不发布、不远端写、不合并、不改用户电脑。
