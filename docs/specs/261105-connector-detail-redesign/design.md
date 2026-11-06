# 连接器详情页改版（#4296）

状态：用户已确认三项决策，已完成本地实现，验收证据见 [本地验收记录](verification.md)。基线 `c1350238bfd47e64db78f25aa97c2edb8f2ad8b0`，当前分支 `feat/connector-detail-redesign`，与 PR #4286 的 `feat/connector-guide-and-rules` 一致；后续 PR base 仍为该分支。按用户要求本地分片提交，不 push、不建 PR、不 rebase、不操作服务器、不派生智能体。

依据：[issue #4296](https://github.com/blade-hq/blade-agent/issues/4296)、用户确认的 `/Users/4paradigm/Desktop/connector-detail-redesign.html`。已读取草案布局、状态、交互和右侧改动理由；浏览器工具返回 `The browser access host is unavailable`，尚未目视验收。草案的连接器/状态切换和右侧理由是评审辅助，不进入产品。

## 目标与不变量

- 所有详情共用紧凑头部：图标、名称、状态点、账号及始终可见的「更多操作」。移除居中大图标、长介绍、账号/来源/操作数表格。外观沿用 PA 现有深浅主题变量，不复制草案固定色值。
- 正常连接无提示；需要用户处理时显示可收起提示。未连接只呈现连接卡片与必要的错误/恢复操作；连接后才显示规则和标签页。正在扫码和部分成功时继续显示真实进度、取消、重试、补授权及“先使用已开通能力”。
- 飞书：使用规则 / 消息推送 / 助手偏好；邮箱：使用规则 / 新邮件推送；GitHub 等只有规则时不画空标签栏。数据、能力和授权由既有接口决定，不硬编码规则组、权限数量或可用性。
- 「更多操作」中的推荐权限、遇到问题、使用帮助进入详情内二级页并可返回；停用、移除、断开先确认，更换账号在带影响说明的表单弹窗中提交；重新核验直接执行并显示结果。
- 本地启用、SuperWork 凭据与推送订阅是三个独立状态；更换布局不能改变它们的语义。保留账号身份、连接 ID 校验、表单 revision、密钥不回显和既有失败恢复。

## Coverage scan：入口、消费方及输入形态

以下均按当前源码核对；包声明与测试夹具是本轮形态采样来源，未读取线上账号或凭据。

| 入口 / 当前落点 | 本期调整与保留 |
| --- | --- |
| PA `web/SettingsPanel.tsx` → `Connectors.tsx` → `ConnectorDetailLayout.tsx` | 列表进入详情、返回焦点、不可用连接器、个人连接器删除保留；详情换共享外壳。推送接口 → 指定连接器的 `initialConnectorName` 直达不能丢。增加详情跳转推送接口/规则的宿主回调。 |
| PA `web/ConnectorConnection.tsx` | device/managed 接 SDK，普通 schema 表单及 BrowserPanel 仍由宿主适配；未连接表单内联，更换账号用弹窗；禁止将整个详情嵌进另一张详情。 |
| PA `web/ConnectorAuthorizationCard.tsx` | 对话扫码/补授权/管理员手动核验入口继续消费同一授权逻辑；保留 `request`、capabilities、messageId、完成回调和继续任务。详情改版不把偏好和标签塞进恢复卡。 |
| BA `web/apps/web/src/pages/ConnectorsPage.tsx` → SDK `AccountConnectors.tsx` | 目前没有独立详情页，device、managed、普通配置及 browser 分别开弹窗；统一管理详情并消费共享布局，保留列表、新建、编辑、删除及通过对话创建。卡片上的断开/停用也收敛到同一确认动作。 |
| SDK `ConnectorPanel.tsx` ← `rich-input/ConnectButton.tsx` / `ChatInput.tsx` | 内置 Web、扩展侧栏、嵌入宿主均走这条选择/连接链；保留会话启用、待发送选择、禁用原因及 onUse 完成语义；详情使用共同实现。 |
| SDK `ConnectorConnection.tsx` → `DeviceConnection.tsx`、`ManagedConnection.tsx` | 共享授权与动作所有权继续留 SDK；拆出可组合的内容区，让头部、提示、菜单、规则、推送不再竖向重复。邮箱不能只改 PA 包装层。 |
| SDK `ConnectorRulesPanel.tsx`、`AccountConnectorRules.tsx` | 保留 read/update、刷新去旧、分类、三态、计数、恢复默认及操作明细；适配标签内容布局与授权标签。当前 browser 弹窗也已接入规则，不得退化为仅登录 iframe。 |
| SDK `BrowserConnectionDialog.tsx`；BA `ConnectorAuthorizationPage.tsx`；SDK `chat/markdown/ExternalAnchor.tsx` | 账号管理进入共享详情；显式登录链接仍进入授权过程。保留 iframe 鉴权绑定、origin/source 校验、关闭消息、浏览器控制释放及提交失败恢复。直接 `/connector-auth/:name` 不依赖先打开列表。 |
| PA `SettingsPanel.tsx` 的 RulesPane、PushPane；`ConnectorGuideAction.tsx` | 偏好、重新设置、规则查看和推送入口由 PA 注入；复用原有数据与动作，不再保存另一套配置。 |

输入采样：`builtin/connectors/*/plugin.json` 中飞书是 device、QQ/网易邮箱是 managed、GitHub 是普通配置且 token 为 writeOnly；GitHub 的 `config.schema.json` 有长帮助文本。另覆盖 browser 授权、个人连接器、无需配置、非法/不可读 schema、未声明规则、单/多分类、权限 unknown、本人未授权、订阅 paused/not_bound/missing、本地 enabled=false 但 SW 仍 connected，以及授权进行中/过期/部分成功。正常形态可操作，无法读取/不支持的形态明确提示并可恢复，不归为“已断开”。

## SDK 与宿主边界

建议在 `agent-react` 的 `./connectors` 提供 `ConnectorDetail`（等价命名可调整），由 SDK 统一头部、三态展示、可收起提示、菜单、二级页返回、单/多标签结构及动作确认。参数包括展示信息、共享状态投影、actions、rules 内容、connection 内容及可选的 push/preferences/help/diagnostics 插槽；没有的宿主能力不生成空标签。SDK 不导入 PA API、路由或 CSS。

Device/Managed 在 SDK 内保有唯一的 read/act/busy/授权轮询与连接结果；以 hook 或组合内容组件供详情和对话授权卡消费，避免第二套读取、重复轮询或宿主复制状态判断。普通表单继续使用 schema 契约，不新增凭据存储；浏览器登录内容按需打开。新增公开入口同时检查 `src/connectors.ts`、`src/index.ts` 及发布产物，避免只在 internal 可用。

PA 注入经过身份验证的 api 回调、品牌图标、规则来源列表、重新引导及设置导航；BA 用 BladeClient 接线。SDK 的状态投影区分“已连接 / 需要处理 / 未连接”，细分文案仍保留“已停用”“推送已暂停”“待核验”；暂停推送不能伪装成账号断开，可选权限缺失不能让已开通操作消失。

菜单、确认框、表单弹窗、标签和折叠使用 `@blade-hq/ui` 的 Radix/shadcn 组件及 OverlayRootProvider，不照搬草案手写定位/焦点处理。更多操作始终可见；若保留其他悬停按钮，用 HoverRowActions 或 `[@media(hover:none)]:opacity-100`，不让不可见按钮占宽。扩展的 Tailwind @source 和嵌入样式产物一起核对。

切换标签/二级页不销毁进行中的授权；连接器身份变化或关闭后释放轮询、浏览器控制及请求监听，晚到结果不能写入新账号。动作 pending 时禁用重复提交，失败留在原位置并允许重试，不引入业务状态机。

## 功能迁移对照

| 原能力 | 新位置与语义 |
| --- | --- |
| 扫码、选择/补充能力、本人补授权、管理员处理、取消及重试 | 未连接卡片或需要处理提示中的授权流程；全部推荐权限二级页仍可继续开通。 |
| 重新核验、权限与能力明细 | 菜单直接核验并反馈；「飞书官方推荐权限」二级页。技术 scope 留在诊断中，业务页显示名称。 |
| 邮箱授权码 / GitHub token / 通用配置 | 未连接卡内填表，帮助默认收起；已连接时菜单更换账号，提交成功才替换显示，不先断开旧连接。 |
| 停用及重新启用 | 菜单确认停用，仅影响 BA 使用；已停用时提供重新启用，不要求重新扫码/填密钥。 |
| SW 移除与重新连接、普通连接断开、个人包删除 | 菜单分别确认，准确说明影响；保留现有动作与条件，不把删除包和删除凭据合成一个接口。 |
| 推送 pause/resume/bind | PA 飞书/邮箱推送标签；更新助手接收地址移入「遇到问题」。没有 PA 绑定能力的宿主不提供 PA 控件。 |
| 排查编号、步骤、最近错误、运行/投递记录、修复 | 「遇到问题」二级页，保留已有诊断数据与动作；只显示接口确有的数据，不伪造草案的 24 小时统计。 |
| 助手偏好、重新设置、查看全部规则 | PA 偏好标签按 `rule.source === connector.name` 展示原规则文本，复用 ConnectorGuideAction 和规则导航；无数据时显示空态。 |

## 已确认的决策（2026-11-05）

1. **宿主范围**：建议 BA/扩展/嵌入 SDK 共用详情结构，但只显示自己拥有的能力；“助手偏好”和 PA 推送设置由 PA 注入，不为 BA 新建偏好/订阅后端。用户已确认。
2. **邮箱断开语义**：草案写“断开”，现有 managed 邮箱的本地停用不会清除 SW 授权码，`remove` 才会停止收推并清除凭据。建议同时保留「在此助手中停用」和「移除邮箱连接」，更换账号调用原 credentials；普通 GitHub 继续叫「断开连接」。用户已确认。
3. **草案的数据边界**：建议偏好展示来源规则原文，不结构化抽取“重要的人”等固定字段；诊断只呈现当前真实数据，不新增发送测试消息接口或补做统计。频率按 issue 约定等 #4285 合并再接，本期先保留现有开关及跳转推送接口。用户已确认。

## 实施切片与验收

确认后每个可观察结果一个 commit（共享能力与宿主接线同片完成）：① 飞书详情的紧凑头部、菜单、状态提示、推荐权限/诊断二级页和 PA 标签；② managed 邮箱/GitHub/通用表单的连接卡、更换账号及动作确认，贯通 PA 与 BA；③ 网页登录和对话/扩展/嵌入入口接线收尾，生产浏览器与体积验收。片内先做 SDK，再让宿主消费；不留下另一入口独用的旧详情。测试及对应证据随每片提交。

- 交互回归按动作核对：扫码两步、手动/自动补授权、取消/恢复、部分成功、填表与更换、启停、移除、删除、诊断、核验、pause/resume/bind、偏好重新引导和来源规则更新；覆盖失败后重试及下一次仍能操作。针对真实行为写测试，不为单纯间距/文案写镜像断言。
- 对 SDK、PA、BA 执行相关 typecheck/lint/测试及生产构建；截图必须来自本地生产构建和真实浏览器。PA 与 BA 各覆盖深/浅 × 桌面/触屏 × 已连接/需要处理/未连接（适用状态），至少取飞书、QQ/网易邮箱、GitHub 和一个网页登录形态；记录 viewport、触屏能力、状态数据来源、构建 SHA。菜单、确认框、二级页、键盘焦点及触屏按钮实际操作。
- 保留 BA route-loader 按需加载；PA 当前 SettingsPanel/授权卡为静态导入，改造不得经这些入口再拉入整套浏览器/表单重库。比较生产首屏递归静态依赖、modulepreload 和浏览器冷启动请求；冷缓存切换保持原外壳/内容，首次直达只用局部骨架，不全页闪白或预热所有详情。
- I1/I2/I4/I5 不改输入/运行/压缩/归属协议；I3 的连接器工具可用性及 PA 引导入口属于关联回归。UI 数据夹具只能证明显示/请求契约，不能证明真实扫码或工具执行。若整体验收涉及 PA 发布/引导，需真实存储、runner、工具和时间线证据及下一条输入继续消费；本任务不获服务器访问授权，缺失证据明确列出，不能拼 mock 宣称 E2E。

本 PR 不做：规则语义或 API 更改、权限强制编排、新后端偏好/诊断统计模型、推送频率实现、版本握手、历史兼容迁移、服务器登录/部署。本地实现、相关测试与生产构建已完成，截图结果和未执行的真实授权边界见 [本地验收记录](verification.md)。
