# 设计

## 所有权

BA 的 pluginconfig 加密 connection_state 是权威凭据来源。内置飞书连接器使用服务端 device authorization，CLI 用官方固定版本及环境凭据接口；App Secret 和 refresh token 的权威加密存储在 BA，沙盒只接收短期令牌。SW 通过独立服务令牌获取机器人应用凭据与绑定，永远不取得用户 OAuth 凭据。

应用注册使用官方 PersonalAgent device flow；用户授权使用只读消息范围。服务端限定飞书官方域名，不接受调用方指定 OAuth 主机。凭据刷新先以 connection revision CAS 取得有界租约，防止多实例同时轮换 refresh token；完成写入仍受原 revision 约束，断开优先。授权过程保存在加密状态中，可跨请求和重启继续。

## 调用链

BA / SDK 共用 device 授权接口和 UI；PA 位于 apps/personal-agent，通过 SDK 转发接入，并绑定当前用户的 PA Push 地址。SW 使用单独管理的机器人连接，不覆盖现有本人模式。SW 定期取得完整绑定快照，建立长连接，事件入现有持久消息与推送队列；无法续租即停止接收。一个应用只归属一个受管连接，避免多个用户瓜分事件。

BA connector admission 不把原始受管状态投给沙盒；实际 dispatch 才取得短期 TAT/UAT。消息发送工具强制 bot，消息读取工具按明确身份选择。凭据服务不可用时不退回沙盒已有登录态。

## 覆盖与验证

涉及连接器列表/详情/接入/断开、SDK AccountConnectors、PA 设置页、agent lazy MCP dispatch、SW 启动恢复及停止。目录发现不进行网络取令牌。测试覆盖加密与泄漏、跨用户、并发刷新、断开与旧请求、重启恢复、CLI 身份/私有元数据、SW 重复事件/可靠投递及 PA 绑定。

真实扫码、租户权限和 226 部署验证另列证据；离线测试不能声称真实飞书验收。飞书消息事件订阅、可见范围及用户未读状态以授权账号的实际能力为准。

## 部署配置与验收边界

BA 与 SW 服务端配置同一个随机 `BLADE_CONNECTOR_SERVICE_TOKEN`（至少 32 字符）；SW 配置 `BLADE_CONNECTOR_URL` 为能访问 BA 的服务地址。使用受控网络或 HTTPS，不把服务令牌交给用户浏览器。PA 的 `publicUrl` 必须能被 SW 访问，PA 在完成连接时自动创建/复用当前用户的专用 Push token 并将完整地址保存在 BA 加密状态中。

SW 仅在内存保存机器人应用密钥，读取绑定快照失败立即停止通道，独立租期检查也会停止过期通道；各用户及 PA 目标的消息/投递记录分目录持久化。目的地址变化使用新投递存储，避免旧任务向新 PA 目标投递。重复绑定同一飞书应用的连接全部隔离，不影响其他应用。

发布镜像在构建期校验并安装官方 lark-cli v1.0.98（MIT 许可）。源码开发环境可用 `python3 scripts/install_lark_cli.py --arch amd64 --output builtin/clis/lark-cli/dist` 准备目标 Linux 沙盒资产；本机 ARM 对应 arm64。运行时不下载或执行自动更新。轻量 UI 从 `@blade-hq/agent-react/connectors` 导入，避免 PA 引入整套聊天组件。

飞书应用须启用机器人及 `im.message.receive_v1` 长连接订阅，机器人发送受应用可用范围/群成员资格限制。PersonalAgent 注册流程在不同租户下是否自动开通这些权限尚需真实扫码验证；界面保留飞书应用设置入口。当前实现未宣称所有租户均可两次扫码免管理员审批。个人读取权限也须由飞书授予，CLI 不绕过权限限制。

本次不部署 226，不修改 PA 的 external-events 决策，不自动将收到的回复展示给用户。剩余线上验收：创建应用与读取授权、群消息读取及本人已读状态、机器人联系 A、A 回复进入正确 PA、PA 自主继续/汇总结论、断开后停止接收。
