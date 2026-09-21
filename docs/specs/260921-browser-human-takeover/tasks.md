# 实施与证据

关联 issue：#2916；本期整体一个 PR。

- [x] 分离暂停与结束：整组保留 session；所有界面入口统一暂停/恢复/结束。
- [x] 贯通执行门禁：命令入口、CDP、注入脚本和导航；等待旧执行退出再恢复。
- [x] 覆盖各 frame 的人工输入与单次 Agent 输入识别。
- [x] 背景行为测试：同 session 恢复、组内阻断、重连恢复暂停、读取/停止失败、恢复 HTTP 发送期间再次接管、等待确认时接管。
- [x] Chromium 行为测试：真实滚轮/点击/键盘与跨域 iframe，CDP 不误触发，助手控件不误触发。
- [x] `pnpm --dir browser-extension typecheck`、`pnpm --dir browser-extension build`、侧栏 Biome lint、插件全套 Node 测试通过。
- [x] 独立 Chromium profile 加载实际 MV3 插件：真实 worker、isolated world、CDP 点击/按键、暂停拒绝滚动、同 session 恢复、人工修改值可见、密码不出现在恢复快照。
- [x] 首轮 CI 通过；审查指出的结束后重绑门禁清理问题已补行为回归。
- [x] 第二轮审查：切换服务器/关闭标签共用门禁清理；未连接页面输入不触发接管 IPC，补场景回归。
- [ ] 更新后的 CI 和终审。

后台单元测试使用 API/Chrome 替身；实际扩展回归只替换 BA HTTP/WS 服务，保留真实 Chrome API。测试不包含真实模型服务端到端续跑。没有安装到用户当前浏览器，也没有发版或部署。
