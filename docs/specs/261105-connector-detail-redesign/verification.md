# 本地验收记录

范围：issue #4296。首轮产品代码与截图基线为 `ce3aec6ab`，首轮截图脚本为 `13eea7485`；PR base 仍为 `feat/connector-guide-and-rules`。本记录是本地源码、构建和 UI 证据，不代表已部署或真实授权端到端通过。

## 实现与消费者

- `dcf32afce`：共享详情外壳、飞书菜单/二级页，PA 来源规则偏好与推送标签，BA 使用自身能力。
- `77b36c5b7`：托管邮箱与普通表单连接卡、更换账号、停用/移除/断开确认，以及推送接口直达。
- `7971d331b`：网页登录管理详情、共享规则紧凑布局、胶囊标签、深浅主题与触屏接线；更新 SDK 文档与生成的公开 API。
- `ba213d27b`：核正飞书未连接状态，修复邮箱 muted 变量冲突和状态文字对比度。
- `ce3aec6ab` 飞书收尾：未连接时包进单张连接卡；权限提示和推荐权限二级页都可直接打开飞书权限管理并重新核验。

PA `Connectors` / 指定连接器直达 / 对话授权卡、BA `ConnectorsPage`、SDK `AccountConnectors` / `ConnectorPanel` / `ExternalAnchor` 均已核对。扩展仍消费同一 SDK，Tailwind 扫描覆盖 SDK/UI 源码；嵌入产物保持 OverlayRootProvider 与依赖门禁。没有复制 PA 偏好或推送后端，也没有改变使用规则接口。

## 命令与结果

| 验证 | 结果 |
| --- | --- |
| `pnpm --dir web typecheck`（提交钩子执行） | 整个 workspace 通过，包含 PA、BA、SDK、扩展等消费者。 |
| `pnpm --filter @blade-hq/agent-react exec vitest run tests/device-connection.test.tsx tests/managed-connection.test.tsx tests/account-connectors.test.tsx tests/connector-rules.test.tsx tests/session-plugin-config.test.tsx tests/connector-panel.test.tsx tests/connector-auth-link.test.tsx tests/local-connector-config.test.tsx tests/pa-connector-layout.test.tsx tests/pa-managed-push.test.tsx tests/pa-connector-guides.test.tsx` | 最终产品提交 `ce3aec6ab` 上 11 个文件、156 项通过；中间状态与邮箱主题修正后相关 73 项也补跑通过。原有 Shadow DOM 确认测试仍有 Radix 开发警告，断言通过。 |
| `pnpm --filter @agent/web exec vitest run src/pages/ConnectorsPage.test.tsx src/pages/ConnectorAuthorizationPage.test.tsx` | 10 项通过。 |
| `pnpm --filter @agent/personal-agent exec tsx --test tests/connectors-layout.test.ts tests/connector-form.test.ts` | 8 项通过。涉及 SDK Hook 的 PA 布局断言移到共享 Vitest 的 React 去重环境，保留节点测试中的图标/配置覆盖。 |
| `pnpm --filter @agent/personal-agent build` / `pnpm --filter @agent/web build` | 两个生产构建通过。构建保留既有大 chunk 提示；不把它等同于首屏重库泄漏。 |
| `pnpm --filter @blade-hq/agent-react build` | SDK、类型及嵌入 bundle 构建通过，嵌入依赖门禁通过（2552 个输入模块）。 |
| `pnpm --filter @blade/browser-extension build` | 扩展三个交付构建通过；没有安装或登录真实扩展。 |
| `pnpm --dir web api:check` | 三个 SDK 的公开面校验通过。 |
| 变更的共享组件 `biome lint`、`git diff --check` | 通过；DeviceConnection 原有 effect 依赖警告仍存在，未为本次样式改版改写授权生命周期。PA 原文件有既有 lint 债务，本轮没有将全量 PA lint 宣称为通过。 |

## 生产浏览器截图

用本机 Chrome `156.0.8078.80` 无头模式，Playwright 驱动实际 PA/BA 生产构建。接口由脚本夹具替代，阻断所有外部主机；扫码/登录画面不访问真实飞书、邮箱或业务服务。PA 浅色使用现有 `mod-workspace[data-theme="light"]` 主题触发条件，BA 使用根元素的 `data-theme`。截图关闭过渡动画。

矩阵：PA / BA × 深 / 浅 × 桌面 `1400×1000` / 触屏 `430×932` × 飞书 / QQ 邮箱 / 网易邮箱 / GitHub / 网页登录 × 已连接 / 需要处理 / 未连接，共 120 组。每组验证状态文案、可见的更多按钮、菜单、诊断二级页返回和适用的危险动作取消；检查页面异常与详情水平溢出。PA 已连接时额外切换推送/偏好标签并检查头部 DOM 连续性。浅色触屏的菜单/确认框、深色桌面的诊断页有补充截图。

最终结果：120/120 组通过，生成 166 张 PNG；没有页面运行异常、详情水平溢出或无关重库脚本请求。菜单、诊断返回、危险动作取消、PA 推送/偏好标签及头部连续性均通过。

产物目录：`/tmp/connector-detail-redesign-complete/`，含 `metadata.json`、`matrix.json` 和 PNG；[本地截图画廊](/tmp/connector-detail-redesign-complete/index.html) 可按名称筛选查看。构建、测试及体积日志在 `/tmp/connector-detail-redesign-evidence/`。以上目录是本地临时验收产物，未加入产品或 Git。

复跑（先完成生产构建，再分别启动两个本地静态服务）：

```bash
python docs/specs/261105-connector-detail-redesign/serve-production.py apps/personal-agent/dist/web 4876
python docs/specs/261105-connector-detail-redesign/serve-production.py web/apps/web/dist 4877
CONNECTOR_DETAIL_EVIDENCE_DIR=/tmp/connector-detail-redesign-complete \
  node docs/specs/261105-connector-detail-redesign/verify-browser.mjs
```

## 首屏与边界

以只含设计的 `1a2ac46d8` 导出到临时目录，用同一套已安装依赖构建作对照。递归检查入口静态 import 和 HTML modulepreload：PA 压缩 JS 增加 5567 bytes（原始增加 23962 bytes），BA 压缩 JS 增加 1821 bytes（原始增加 14996 bytes）。BA `node web/scripts/check-first-screen-size.mjs` 通过，Monaco、Excel、终端、图表等重库仍在按需侧。浏览器实际脚本请求逐组保存在 `matrix.json`，直接打开详情所需的资源不计作无关页面的首屏预热。

保持 BA route-loader，不预热全部页面；详情标签/二级页切换保留外壳。SDK 表单帮助仅在连接器调用方传 `collapseHelp` 时折叠，其他配置表单保持现有使用方式。

未执行：真实飞书扫码/补授权、邮箱凭据验证、GitHub 令牌验证、跨机沙盒、runner 工具执行、PA 发布主链路及真实扩展/嵌入宿主端到端。I1/I2/I4/I5 协议未修改；I3 的授权动作与工具可用性属于关联边界，现有回归测试只能证明客户端调用与恢复行为。遵守“不登录或改动服务器”，没有为补这些证据使用线上环境；后续真实联调仍需单独安排，不能拿本记录替代。

没有 push、建 PR、rebase、部署或派生智能体。

## 截图反馈追加验收（2026-11-05）

本轮产品与截图脚本基线 `da918b2c5`，全部为追加提交：

- `4f8f44e14`：提醒框使用 PA 琥珀色变量与 40% 边框、7% 底色。右上角仅一个收起/展开按钮；收起后显示真实待开通权限数。权限明细默认收起；框内只保留权限管理按钮和重新核验文字操作。原来的续办权限、本人补授权、使用已开通能力与授权进度保留在权限二级页。
- `008a7682b`：邮箱、表单与网页登录型连接器从菜单更换账号前显示影响确认；取消不会进入更换流程。
- `3443f4ccb`：截图和规则组件夹具共用真实目录快照，取自 SuperWork `9b035abc` 的四个业务域，共 13 个规则组、102 项操作，保留 BA 的独立表情回应分组语义。同名业务分类合并为一个筛选项，避免目录中的 `im` 与 `messages` 产生重复的“消息与群组”筛选按钮；逐分类显示与隔离有测试。
- `da918b2c5`：新增定向补拍模式和离线画廊生成器。

验证：SDK 相关 11 文件、159 项测试，BA 页面 10 项测试，PA 图标/表单 8 项测试通过；workspace 类型检查、公开 API 校验通过。PA、BA、SDK、扩展生产构建通过。变更组件 lint 无错误，DeviceConnection 保留已有 effect 依赖警告。首屏依赖门禁通过，无重库进入首屏；相对首轮设计基线，PA 入口闭包 gzip 增加 5848 bytes，BA 增加 2123 bytes。

指定补拍：PA 深色桌面、浅色触屏 × 飞书需要处理、网易邮箱与 GitHub 已连接，6/6 组通过、49 张截图。包含 ⋯ 菜单、提醒收起、推荐权限二级页、遇到问题二级页、停用/移除/断开/更换账号确认，以及飞书消息推送与助手偏好；另外逐个切换四个业务分类，消息分类包含表情回应。已人工抽查琥珀色提醒、分类、二级页、触屏确认框和两个标签截图。

完整 PA/BA × 深浅 × 桌面/触屏 × 五类连接器 × 三种状态矩阵复跑 120/120 通过，生成 166 张 PNG，无页面异常或详情横向溢出。新版画廊共 215 张截图，包含上述 49 张定向补拍；画廊的浏览器筛选检查通过。

补拍产物：[新版截图画廊](/tmp/connector-detail-redesign-review/index.html)，完整矩阵在该目录 `full/`。元数据记录源码提交、Chrome 版本及夹具来源。真实登录、扫码、授权、推送与 runner 验证边界沿用前文；本轮没有接触服务器。

复跑新增命令（生产构建和两个本地静态服务就绪后）：

```bash
CONNECTOR_DETAIL_EVIDENCE_DIR=/tmp/connector-detail-redesign-review/full \
  node docs/specs/261105-connector-detail-redesign/verify-browser.mjs
CONNECTOR_DETAIL_REVIEW=1 CONNECTOR_DETAIL_EVIDENCE_DIR=/tmp/connector-detail-redesign-review \
  node docs/specs/261105-connector-detail-redesign/verify-browser.mjs
python docs/specs/261105-connector-detail-redesign/render-gallery.py /tmp/connector-detail-redesign-review
```

## 文案、菜单说明与推送开关追加验收（2026-11-05）

本轮按用户要求合成一个追加提交，未 amend：

- 共享规则面板按飞书规则 ID 中既有的效果显示“查看 / 发送 / 表情回应 / 创建和修改 / 删除”，并使用草案中的五种具体说明。分类筛选时去掉组名中的分类前缀，选择“全部”时显示分类前缀；保存仍提交原始规则 ID。GitHub、邮箱等其他连接器继续消费自身规则文案。夹具补入 BA 真实的发送/回复别名，现为 14 组、104 项操作；别名的“消息”与目录的“消息与群组”在筛选条合为同一业务分类。
- SDK 动作支持可选 `description`，内置详情菜单的每个动作与 PA 注入的删除动作都提供小字说明，危险项同样显示。草案已有的说明原文复用，额外保留的核验/帮助等入口补充对应操作说明。网页登录宿主注入“重新登录业务账号”，GitHub 使用草案的“重新填写访问令牌”。菜单继续由 Radix 管理焦点与关闭。
- 飞书推送卡使用 `settings-surface`，左侧说明、右侧 Radix 开关。已接入时开关关闭调用 `pause`，暂停时开启调用 `resume`，尚未接入时开启仍使用既有 `bind`；没有新增接口或推送频率设置。

验证：SDK 相关 11 文件 160 项测试、BA 页面 10 项测试通过；workspace 类型检查、SDK 公开 API 校验、PA/BA/SDK/扩展生产构建与首屏依赖门禁通过。共享变更组件 lint 无错误，DeviceConnection 仍有既有的 effect 依赖警告。

生产构建 + Chrome 定向验收：PA 深色桌面和浅色触屏 6/6 组通过（55 张截图），覆盖飞书分类、全部分类、菜单、推送开启与暂停状态及既有确认框；BA 深浅色与桌面/触屏 4/4 组通过（6 张截图），本轮画廊共 61 张。浏览器断言每项菜单都有小字说明，并实际检查推送开关发出的最后两个动作是 `pause,resume`。截图人工抽查规则名称和说明、菜单小字及推送面板背景与布局。此轮是本地接口夹具验收，未重复声明真实授权、消息接收或 runner 端到端通过。

[本轮新版截图画廊](/tmp/connector-detail-redesign-polish/index.html) 仅包含当前产品代码的补拍图；前两轮画廊保留原样，作为历史验收记录。截图元数据记录拍摄时的父提交和工作区状态，提交完成后另记 `committedAs`，对应本轮单个追加提交。

```bash
CONNECTOR_DETAIL_REVIEW=1 CONNECTOR_DETAIL_EVIDENCE_DIR=/tmp/connector-detail-redesign-polish \
  node docs/specs/261105-connector-detail-redesign/verify-browser.mjs
CONNECTOR_DETAIL_HOST=ba CONNECTOR_DETAIL_PROVIDER=feishu CONNECTOR_DETAIL_STATE=connected \
  CONNECTOR_DETAIL_EVIDENCE_DIR=/tmp/connector-detail-redesign-polish/ba \
  node docs/specs/261105-connector-detail-redesign/verify-browser.mjs
python docs/specs/261105-connector-detail-redesign/render-gallery.py /tmp/connector-detail-redesign-polish
```

## PA 镜像构建夹具修复（2026-11-05）

集成镜像的 PA Docker build 暴露测试夹具跨目录依赖：`apps/personal-agent/tests/fixtures/connector-rules.tsx` 导入 docs 下 JSON，但 Docker 构建输入未包含 docs，因此 tsc 报 TS2307。本分支也有同一问题，按用户要求独立修复，不能仅留在集成分支。

先暂时移开文档 JSON 运行 PA typecheck，实跑 exit 2 复现；再把构建/测试所需夹具放进 PA tests/fixtures，PA 预览、共享组件测试与浏览器验收脚本统一消费应用内夹具。docs 原始快照保留为历史记录，产品运行逻辑、Dockerfile 及镜像运行配置均不改。移开文档 JSON 后 PA 完整生产 build 实跑 exit 0，证明构建不再依赖该 docs 文件。

本分支独立验证：PA 全量串行测试 429 项通过；PA 类型检查（生产 build 内的 tsc）与生产构建通过；共享组件相关三文件 23 项通过、agent-react typecheck 通过。浏览器脚本语法检查与 diff 检查通过。原始日志仅存本机 `/private/tmp/integration-78-20261105/detail-redesign-fix/`，未以该夹具检查冒充真实 78 授权/runner 验收。

## 紧凑收起提示条（2026-11-05）

将收起状态改成单行小提示条，左侧琥珀色圆点和真实待开通数量，右侧“展开 ›”。生产浏览器测得高度 28px、字号 12px、上下内边距各 4px、圆角 6px。展开后保持原提醒内容。本轮未修改消息推送标签或频率选择器。

62 项详情/授权相关测试、PA 生产构建与变更外壳 lint 通过；使用 63 项待开通权限的离线夹具完成一张 Chrome 深色桌面补拍，并核验上述实际尺寸。截图见 [紧凑提示条](screenshots/pa-feishu-notice-collapsed-dark-desktop.png)，不代表真实授权端到端通过。

## 权限提醒收起状态持久化（2026-11-05）

沿用 SDK 设置组件现有的 localStorage + try/catch 方式，没有新增通用存储层或接口。PA 与 AccountConnectors 提供实际连接器名；待开通权限按 identity/scope 去重排序后生成摘要，组成独立记忆键。相同集合刷新或排序变化后保留收起，新集合使用新键并默认展开。读写失败时不阻断当前内存内展开/收起操作。

先补“刷新后保留收起，顺序变化不展开，同数量的新权限重新展开”测试：修复前因重新挂载后仍出现“收起”按钮而失败，修复后通过。再覆盖连接器名称隔离、localStorage 读写抛错回退。相关 4 文件 94 项测试通过：

```bash
pnpm --filter @blade-hq/agent-react exec vitest run tests/device-connection.test.tsx tests/account-connectors.test.tsx tests/pa-managed-push.test.tsx tests/pa-connector-layout.test.tsx
```

PA 与 SDK 生产构建、公开 API 校验通过，变更外壳 lint 无错误（DeviceConnection 既有 effect 依赖警告保留）。Chrome 本地生产构建与离线夹具另行验证实际刷新后仍收起、同数量换入新权限后自动展开；记录在 `/tmp/connector-detail-redesign-persistence/persistence-result.json`。此次不新增频率接口，不修改消息推送标签或 BA/runner 后端；由集成负责人合入后仅重出 PA 镜像，备份并替换 78 PA。

## 助手偏好主题 / 答案展示（2026-11-05）

只调整 PA 注入的助手偏好面板：飞书来源规则按第一个中文或英文冒号分为灰色小号主题和答案，无冒号时整句展示；不改写存储的规则。列表下补充可在规则页修改/删除或跟助手重新设置的说明，保留原有两个入口。

PA 生产构建和相关 3 文件 16 项测试通过。Chrome 驱动本地生产构建，使用离线夹具核验中文/英文冒号拆分、无冒号原句、排除其他来源规则、12px 灰色主题左列、说明文案及两个入口。截图见 [助手偏好主题与答案](screenshots/pa-feishu-preferences-topics-dark-desktop.png)。未修改说明书引导流程、消息推送标签或频率接口；集成部署由负责人等待 pa-a 与本分支均 push 后统一执行。

## 2026-11-06：#4286 squash 后同步 main

按合并授权执行 `git merge origin/main`（562ea3cce），未rebase。保留main中的四题引导/网关开关说明、已连接旧用户零同源规则的重设入口及#4320首次授权服务端推荐能力；保留本PR详情结构、折叠持久化与邮箱诊断修复。未带入#4285频率/表情开关UI，未访问或部署78。

冲突修复后工作区类型检查、SDK公开API报告校验、agent-react（含嵌入）/PA/BA Web/扩展生产构建通过。共享React全量首轮953项通过，三组因自动合并残留旧详情函数无法加载；删除重复实现，并将旧邮箱设置测试改为进入“新邮件推送”标签检查原暂停入口后，受影响10文件133项全部通过（包含其余原先通过的连接器测试）。PA全量436项通过。日志 `/tmp/connector-4301-main-{types,react-tests,affected-tests,pa-tests,sdk-build,pa-build,web-build,extension-build}.log`。Go系统版本过旧，补用本机Go1.26运行说明书相关测试，日志`/tmp/connector-4301-main-go-guide.log`。

既有P2按用户限定不扩展：确认框焦点、旧读取覆盖断开、无app_id时结构化错误隐藏、单有名分类混有未分类组时compact可达性。均在PR说明/回复；不能把对应路径声称为通过。本轮只同步main与适配既有测试，不改变上述产品逻辑。
