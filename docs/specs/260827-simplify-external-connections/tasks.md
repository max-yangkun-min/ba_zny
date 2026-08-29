# 实施计划

- [x] 1. 抽取连接会话启动能力
  - 创建 GitHub/飞书 provider 到 Prompt 的映射。
  - 实现新标签页占位、Session 创建和 Prompt 发送。
  - 支持 URL Prompt 发送后清理。
  - _需求：2、3、5_

- [x] 2. 重做连接弹层 UI
  - 将入口改为代码仓库和办公应用两个分组。
  - 添加 GitHub、GitLab、Gitea、飞书、钉钉、企业微信图标。
  - 实现 hover 文案和仅 GitHub/飞书可点击规则。
  - 移除状态、账号、轮询和解绑 UI。
  - _需求：1、4_

- [x] 3. 接入 GitHub 和飞书 Prompt
  - 编写 GitHub CLI 检查、授权、复检和 setup-git 指引。
  - 编写飞书 CLI 初始化、授权、复检指引。
  - 明确 CLI 缺失时的用户可读错误。
  - _需求：2、3_

- [x] 4. 确认旧连接后端状态机已清理
  - 最新 `main` 已不包含 GitHub status/login/poll/logout 路由、登录进程缓存及其测试。
  - 新前端不调用旧 API。
  - _需求：4_

- [x] 5. 预装并验证 lark-cli
  - 确认 lark-cli 包名和固定版本。
  - 在现有产品镜像构建流程中预装 `gh` 和 `lark-cli`。
  - 确认 Agent 执行环境可以直接调用两个命令。
  - _需求：2、3、5_

- [x] 6. 确认旧 Skill 文案已清理
  - 最新 `main` 已不包含旧 GitHub 连接 Skill 或旧授权 API 约定。
  - _需求：2、4_

- [x] 7. 补充测试并验收
  - 添加前端连接弹层和单次 Prompt 测试。
  - 添加会话启动失败和 CLI 缺失提示测试。
  - 执行相关 lint、前端测试和后端测试。
  - _需求：1-5_
