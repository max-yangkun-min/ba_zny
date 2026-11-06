# 78 BA 内置 Web 与 SDK 宿主验收

2026-11-06，真实 BA `http://192.168.130.78:8020`，版本 `feat-connector-all-78-integration-ab03f21`。未改变78的配置、镜像或连接配置，未发送消息。沿用授权验收身份，经真实 `/api/auth/me` 认证，不拦截接口响应。

## 结论与真实缺陷

深色桌面1440×1100、浅色触屏430×932各覆盖飞书、GitHub、网易邮箱、未连接QQ邮箱。菜单、官方权限页、飞书/GitHub排查页、28px折叠条与刷新记忆、停用/移除/断开/换账号确认框（仅取消）、未连接表单可用，无详情横向溢出。BA仅有使用规则内容，按已确认宿主边界不提供PA偏好/推送标签；未把无标签误算为切换通过。

线上网易邮箱的“遇到问题”会崩溃：真实runtime只有邮箱同步字段，组件误读飞书channel_events.length。未连接QQ邮箱请求诊断会422。修复SDK诊断契约与共享显示：邮箱读取真实同步时间/失败次数/重试时间，飞书保留原通道记录；无connection_id不发诊断请求。未新增统计、服务端接口或测试消息。回归测试修复前失败；修复后17项邮箱测试通过，本地生产构建接真实78后端8/8浏览器用例通过，包括两个诊断页面。

扩展本地产物用缓存Chromium1223加载真实unpacked extension，真实78 bearer写入一次性浏览器profile；执行现有bot:connectCurrentTab接线后，430px侧栏能打开SDK连接器面板、飞书详情/折叠/菜单/停用确认框（取消）和QQ未连接表单。未发送任务、未创建扩展会话。品牌Chrome忽略load-extension，改用已安装的Chrome for Testing；不依赖下载成功。

嵌入 `<blade-chat>` 已生产构建并在本地静态站接真实78启动，无pageerror；默认LightComposer仅有会话插件入口，没有连接器管理入口，因此未覆盖其连接器详情/菜单/确认框，不新增宿主入口。自动产生的两条空白SDK会话已精确删除并清理workspace，见cleanup.json。

## 证据

[截图画廊](evidence/ba78-20261106/index.html)，含线上崩溃与本地修复后的对照；[真实BA结果](evidence/ba78-20261106/ba-results.json)、[本地生产修复结果](evidence/ba78-20261106/local-production-results.json)。BA结果中的网易/QQ仅代表除已另记诊断缺陷以外的用例通过。

原始命令、脚本、日志及全部截图：`/tmp/connector-detail-ba78-20261106/`。

- `ssh -o BatchMode=yes kvm01 'hostname; docker ps --format "{{.Names}} {{.Image}} {{.Ports}}"'`；`curl -fsS http://192.168.130.78:8020/api/version`。
- `node /tmp/connector-detail-ba78-20261106/verify-ba.mjs`，ba-browser.log；Playwright Chrome headless，真实BA，无接口mock，连接器请求均GET。
- `pnpm --dir web --filter @agent/web build`；`node .../serve-production.mjs`；`node .../verify-local.mjs`，web-build.log/local-browser.log。静态生产dist本地服务18497，API代理真实78，未部署。
- `pnpm --dir web --filter @blade/browser-extension build`；`node .../launch-extension.mjs`，extension-build.log/extension-browser.log。
- `pnpm --dir web --filter @blade-hq/agent-react build:embed`；`node .../embed.mjs`，embed-build.log/embed-errors.json。
- `pnpm --dir web --filter @blade-hq/agent-react exec vitest run tests/managed-diagnostics.test.tsx tests/managed-connection.test.tsx tests/device-connection.test.tsx`；SDK client/react typecheck；public API报告更新。

## 保留范围

确认框初始焦点实测未进入弹窗（既有P2），不宣称键盘焦点通过；已按用户要求在[PR回复](https://github.com/blade-hq/blade-agent/pull/4301#issuecomment-6679193347)。旧读取晚到覆盖断开状态未复现，按范围[回复暂不处理](https://github.com/blade-hq/blade-agent/pull/4301#discussion_r4489866640)。未执行真实扫码、补授权、填凭据保存、停用/移除/断开、规则写入、模型/runner或流式历史主链路；I1–I5未被诊断展示改动触达，不能用本次页面验收替代主链路验收。未改Python、身份、订阅或存储服务。

## 后续指定P2：权限故障复发

按追加要求，缺失应用权限集合归零时清除该连接器的折叠记录，记录key加入connection_id/app_id；不增加状态机。新增一条missing→granted→missing回归，同时验证更换连接不会复用折叠状态；旧实现61通过/1失败，修复后DeviceConnection62项通过（连邮箱诊断共63项）。原有刷新、排序稳定、新集合展开、连接器隔离和存储不可用回退测试仍保留。日志notice-before.log/notice-after.log，存储访问/删除均在try/catch内。
