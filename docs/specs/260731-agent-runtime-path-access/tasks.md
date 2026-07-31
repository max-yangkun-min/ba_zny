# 实施计划

- [x] 1. 建立路径守卫覆盖面
  - 枚举文件工具、命令工具、sandbox、daemon 与平台文件 API
  - 采样相对路径、绝对路径、`..`、符号链接、POSIX 和 Windows 输入
  - _需求：1、2、3_

- [x] 2. 添加回归测试
  - 验证 sandbox 文件工具与 Bash/BgBash 接受工作区外路径
  - 验证 daemon 无 `root` 操作接受任意路径
  - 验证 daemon 带 `root` 操作仍阻止越界
  - _需求：1、2、3_

- [x] 3. 放开智能体运行时路径
  - 统一 Read 与其他文件工具的路径解析语义
  - 移除 sandbox provider 的 workspace/Home 白名单
  - 移除 daemon 智能体 RPC 的 allowed roots 白名单
  - _需求：1、2_

- [x] 4. 更新工具提示
  - 更新工作区路径说明
  - 更新 Grep 工具描述
  - _需求：4_

- [x] 5. 验证与审查
  - 运行 Python、Go 定向测试与 lint
  - 运行项目全量自动化检查
  - 确认 Server、planning、归档与平台状态边界未被移除
  - _需求：1、2、3、4_
