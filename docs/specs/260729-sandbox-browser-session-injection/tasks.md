# 实施计划

- [x] 1. 从真实会话组装浏览器认证配置
  - 读取现有会话环境中的 API URL 与 Token
  - 补充用户可见 Blade Agent 地址
  - 只向默认 Docker 沙箱提供实时解析器
  - _需求：1、3_

- [x] 2. 将认证配置写入用户持久目录
  - 使用 Docker archive 写入 `browser-auth.json`
  - 覆盖首次创建、容器复用、Token 更新和撤销路径
  - _需求：1、2、3_

- [x] 3. browserd 自动注入 Origin 登录态
  - 读取并校验认证配置
  - 通过 CDP 写入或清除 API Origin localStorage
  - Origin 变化时清理旧地址
  - Chrome 重启后重新注入
  - _需求：1、2_

- [x] 4. SDK 授权页使用沙箱 Origin 凭据
  - 未登录时从 API Origin localStorage 读取 Token
  - 通过 Bearer 重新加载授权页并提交确认
  - 无沙箱凭据时保持原登录流程
  - _需求：1、3_

- [x] 5. 补充测试并完成回归
  - 运行 Python 定向测试
  - 运行 browserd Go 测试
  - 更新任务状态
  - _需求：1、2、3_
