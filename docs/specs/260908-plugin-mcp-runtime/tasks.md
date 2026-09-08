# 实施与验收

- [x] 官方 MCP 配置正文语义与独立认证扩展校验，错误按组件/server 隔离。
- [x] 会话内 mcp2cli wrapper、环境认证、字面 headers、输出脱敏和进程超时清理。
- [x] 持久 descriptor、自动发现和原 server 的工具/资源操作服务。
- [x] daemon 首次 stdio 包准备：暂存、原子发布、不覆盖和普通权限。
- [x] wrapper 在 stdout/stderr 源端并发有界读取，超限清理进程组；固定 client wire guard 使用 `--expect-tool-name`。
- [x] 接通 #2272 选择后的 MCP 准备回调，metadata 移至 server-owned resource root，并删除旧根 MCP 合成路径遗留死代码。
- [ ] 本地 Codex 5.6 high 联合 review、相关 lint/回归及当前 head 线上 CI/Codex 终审。

真实运行验证见 verification.md；完整 sandbox/daemon 镜像与离线 Apps 验收仍由 #2280 完成，不把本地受控进程验证写成镜像验收。
