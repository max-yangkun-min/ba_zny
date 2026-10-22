# 浏览器镜像恢复页面可见性

关联：#3882。基线：1f07be12e。

## 问题与定位证据

本地 PA 显示「正在由你控制」后，画面内点击没有可见反馈。输入探针确认鼠标按下、松开消息完整转发，远端 URL 实际已变化；画面流仅发送首帧，ACK 和心跳正常。

在实际沙盒 HeadlessChrome/153.0.8010.12 中，CDP 报告 `document.visibilityState === "hidden"`、`Page.screencastVisibilityChanged.visible === false`。现有 HTTP 激活以及单独 `Page.bringToFront` 均未恢复可见性。首帧截图兜底掩盖了后续画面不更新的问题。

单独在页面 CDP 连接启用 `Emulation.setFocusEmulationEnabled({enabled:true})` 后，页面变为 visible，连续帧立即恢复。此设置的连接归属也已在同一实际 Chrome 中验证：两个连接启用后，关闭一个仍为 visible；全部关闭后回到 hidden。

## 选择与边界

在 `browserd/screencast.go` 的 `StreamHandler` 中，`Page.enable` 后、启动 screencast 前启用焦点模拟，让被观看的页面按活跃可见页面渲染。

修复由共享 browserd 拥有，PA、内置 Web 和缩略图流都沿原有接口受益。连接关闭沿现有 CDP 释放路径恢复状态，不新增全局状态、心跳、截图轮询或前端重连策略，也不显式发送会干扰其他观看连接的全局关闭命令。

保留现有录屏前台避让、会话鉴权、接管租约与输入开关。观看时可见不等于允许用户输入，输入仍由原有接管状态和 control 参数决定。本次不改录制链路，不包含版本发布或环境部署。

## 验证

- 扩展现有 `TestStreamActivatesTargetBeforeScreencast`，要求 screencast 启动前设置可见性；移除修复时断言失败，恢复后通过。
- macOS：相关 Stream 测试及 `go vet ./...` 通过。全量测试中的 Linux `/proc` 进程检查在 macOS 不适用。
- Linux：`golang:1.25-alpine` 容器内 `go test ./...` 全量通过。
- 真实沙盒：修复前 hidden 且无连续更新；单独启用上述 CDP 设置后 visible 并持续产生帧，多观看连接的释放行为符合预期。
