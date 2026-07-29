# 实施计划

- [x] 1. 扩展消息协议与应用运行时
  - 为 `chat:send` 增加可选 `app_context`
  - 校验并写入上下文文件
  - 注入隐藏运行时说明、合并 CLI `PATH` 和按消息隔离的上下文环境变量
  - _需求：1、3_

- [x] 2. 实现业务 CLI 安装接口
  - 支持 Python 脚本和 Linux 可执行文件
  - 生成开发者自定义命令名的 POSIX 启动器
  - 实现受保护运行时存储、权限校验和 generation 原子切换
  - _需求：2_

- [x] 3. 扩展 JavaScript SDK
  - 增加 `attachApp({ cli, getContext })`
  - 在每次 `send` 前读取和校验上下文
  - 增加 CLI 上传资源调用与公开类型
  - _需求：1、2_

- [x] 4. 扩展 Python SDK
  - 增加 CLI 安装方法
  - 为 `chat` 和 `run` 增加显式 `app_context`
  - _需求：4_

- [x] 5. 更新内置 Skill
  - 扩大到 AI 功能、AI 助手、智能问答和智能体能力意图
  - 补充页面上下文和开发者自有 CLI 的使用说明
  - _需求：5_

- [x] 6. 验证与交付
  - 增加服务端、JavaScript SDK 和 Python SDK 测试
  - 运行类型生成、测试、lint 和类型检查
  - 提交、推送并创建中文 PR
  - _需求：1、2、3、4、5_
