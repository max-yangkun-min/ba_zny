# 实施计划

- [x] 1. 验证 Go Socket.IO 客户端兼容性
  - 对候选库验证 Engine.IO v4、handshake auth、事件监听、ack 和 Go 1.22
  - 使用真实 Blade Server 验证 connect、subscribe、send、stop
  - 记录候选库成熟度和依赖范围，并确定最小实现边界
  - _需求：12_

- [x] 2. 实现 CLI Socket.IO 基础封装
  - 新增 `internal/socketio` 窄接口和事件模型
  - handshake 携带 token、`sdk=blade-cli` 和真实 `sdk_version`
  - 实现 subscribe ack、send、stop ack、事件过滤和安全关闭
  - 覆盖 `chat:start/end/error/system:error` 与断线测试
  - _需求：12_

- [x] 3. 实现 `blade chat run`
  - 新增 `chat` 命令组和 `run` 子命令
  - 实现普通 session 创建、prompt 发送和默认阻塞
  - 实现 `-d/--detach`、timeout、JSON/JQ 输出
  - 确保后台模式在收到可靠启动信号后才返回
  - _需求：1、10、11_

- [x] 4. 实现本地 Solution 与 BizRole
  - 实现 Solution 目录枚举、UTF-8 校验和 symlink 边界
  - 上传临时 Solution asset 并创建 session
  - 实现 `--solution`、`--solution-id` 互斥和 `--biz-role`
  - _需求：5_

- [x] 5. 实现本地 Skill 准备
  - 实现可重复 `chat run --skill`
  - 新增 `blade session upload-skill`
  - 按服务端真实字段渲染上传结果
  - 确保全部 Skill 上传成功后才发送 prompt
  - _需求：6_

- [x] 6. 实现 workspace 上传
  - 新增 `blade session upload`
  - 实现 `chat run/send --file` 和目标路径映射
  - 支持二进制文件和递归目录
  - 接受服务端自动去重并回显实际写入路径
  - _需求：7_

- [x] 7. 实现 `blade chat send`
  - 向已有 session 发送普通文字 message
  - 实现默认阻塞和 `-d/--detach`
  - 处理已有活动 chat、早期失败和 Ask User Question 后续文字输入
  - _需求：2、10、11_

- [x] 8. 实现 `blade chat wait`
  - 实现 REST 状态预查、subscribe、REST 二次确认
  - 实现 Socket 终止通知与 REST 轮询兜底
  - 进入终态后读取 `/messages`，不做本地 patch 聚合
  - 实现聚合历史可见性的有界重试
  - _需求：3、10、11_

- [x] 9. 实现 `blade chat stop`
  - 发送 `chat:stop` 并处理 ack
  - 实现可选 `--wait`
  - 验证停止不删除 session、历史或 workspace
  - _需求：4、11_

- [x] 10. 实现聚合消息 Markdown 渲染
  - 从聚合历史条目选择目标轮次的 assistant message
  - 工具调用渲染为 `tool call: <description>`
  - 渲染普通文本和 Ask User Question 选项
  - 实现文本、JSON 和 JQ 输出
  - _需求：10_

- [x] 11. 扩展 workspace 浏览和下载
  - 新增 `session tree <SESSION_ID> [WORKSPACE_PATH]`
  - 实现 `-L/--level`，默认 4 层，0 表示不限制
  - 文本输出 tree，JSON 输出稳定条目数组
  - 新增 `session copy-dir` 并复用目录下载 API
  - 保持既有 `session files` 和 `session copy-file` 语义不变，下载默认不覆盖本地文件
  - _需求：8、9_

- [x] 12. 统一错误、退出码和信号处理
  - 复用既有 `0/2/4/5/6` 错误分类
  - 增加 timeout `124` 和用户中断 `130`
  - 确保 timeout/Ctrl-C 不隐式发送 stop
  - 区分 Socket `paused` 与 REST `waiting_for_input`
  - _需求：11_

- [x] 13. 校验连接环境变量
  - 从 `BLADE_API_URL` 和 `BLADE_API_TOKEN` 读取连接信息
  - 任一变量缺失时在联网前返回配置错误，并一次列出全部缺失项
  - 确保日志、错误和正常输出中不泄漏 PAT
  - _需求：13_

- [x] 14. 完成测试和文档
  - 执行 `cd cli && make test`
  - 增加真实 Server 的 Socket.IO 协议兼容测试
  - 新增 `scripts/test_blade_chat_cli.sh` 和 `cli/testdata/chat/` 确定性测试夹具
  - 测试环境预先启动真实 Server 并注入 `BLADE_API_URL` 和 `BLADE_API_TOKEN`，脚本不负责启动 Server、登录或获取 PAT
  - 逐条执行需求文档中的验收命令 A-G，不得用测试脚本绕过 Agent 注入 workspace 成果
  - 覆盖普通多轮、Ask User Question、本地资源、后台等待、停止、PPT 生成和二进制下载
  - 更新 CLI `--help` 示例和开发文档
  - _需求：1-13_
