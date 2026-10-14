# 下线电脑镜像

## 目标

移除 #1854 引入并在后续提交中扩展的 appmirrord/`computer` 能力。用户不再看到电脑镜像入口，沙盒不再安装或启动这套服务，镜像构建不再包含其二进制与专用依赖。

## 范围与边界

- 删除 Go appmirrord 与 computer CLI、内置 app-mirror Skill、Python 沙盒注入和会话代理路由、Web 画面与自动跳转、SDK 中仅服务于 computer 命令识别的导出。
- 删除专用的端口、token、环境变量、额外挂载、限流和测试接线；保留仍被 browserd 使用的 WebSocket 代理、二进制更新机制、沙盒通用 GPU 支持。
- 历史设计文档保留为决策记录；现有会话中的旧 `computer` 工具消息作为普通历史内容展示，不再唤起镜像页。
- 不迁移旧 appmirrord token 文件。已有持久容器若残留不再声明的 `/opt/apps` 应用挂载，仍按挂载边界检查处理；仅残留 9224 映射不阻断复用、不触发重建（后续修正见 [旧端口复用设计](../261014-sandbox-port-reuse/design.md)）。新容器不再主动发布电脑镜像端口。

## 验证

扫描所有运行路径，确认无 appmirrord/`computer` 入口或导出；分别运行 Go、Python、前端的相关测试、类型和构建检查。检查冷启动入口中不再包含 noVNC 静态依赖。
