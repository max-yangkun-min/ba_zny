# 实施与验收

关联：BA #3918；SW blade-hq/super-work#4。

- [x] BA 凭据服务、授权入口、内置 CLI 连接器与 SDK / PA 接线。
- [x] SW 受管机器人连接、事件接收与现有 PA 可靠投递。
- [x] 加密、用户/组织隔离、并发刷新、断开胜过迟到结果、重启复用测试。
- [x] bot 发送与 user 读取分离、CLI 不继承已有登录环境、错误脱敏测试。
- [x] SW 模拟回复入 PA、重复消息去重、租期和撤销停止、发送认证测试。
- [x] PA 用户绑定、Push 回归、React 授权恢复/绑定测试；PA/SW 生产前端构建。
- [x] 固定版本 Linux amd64 CLI 构建安装脚本完成下载及 SHA256 校验。
- [ ] 两仓库 PR、CI / review。
- [ ] 真实飞书扫码/权限/事件订阅与 226 端到端验收（本次未部署）。

本地记录（2026-10-23）：BA feishu/sessionmcp/server 测试及 race 专项通过；React 测试 829 通过、21 个既有性能/基线测试跳过；PA 飞书与 Push 共 28 项通过。SW 全包测试排除一个既有 macOS RLIMIT_AS 不兼容测试后通过，新增管理通道和既有 PA/删除链路 race 专项通过。Docker daemon 未运行，因此未在本机构建完整容器镜像。SDK REST 类型生成检查通过。
