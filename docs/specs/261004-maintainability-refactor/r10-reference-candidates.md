# R10：共享 @ 候选请求控制器

关联：子项 #3250；Related to #3240、#3196。基线 `8620cd8`，已包含 R02 结构化历史、R03 扩展发送契约。

## 覆盖与边界

真实重复路径是 HomeInput 与 agent-react/rich-input/ChatInput 的 `FileMention.suggestion.items` 和 `render` 中的迟到知识库刷新。前者文件来自云电脑 HOME，后者来自当前会话；知识库由各自宿主提供，主题来源也保留现有固定适配。扩展直接消费共享 ChatInput，嵌入式轻输入没有这些来源，不把富输入静态引入轻入口。

只移动候选并发启动、初次等待预算、请求序号/作用域判断和菜单订阅时序。DOM/React 根、菜单定位、宿主查询服务、节点插入和发送均留在原调用方。不存在可注册来源或插件 registry。

## 所有权与时序

- 每个编辑器通过 `useReferenceCandidates` 持有一个 controller，固定来源是 kbs/topics/files，结果按固定分组顺序输出，附 loading/errors。
- 三路并发；全部完成即返回，否则 300ms 后返回已到达分组。既有 KB 短等待预算推广到文件与主题，任何慢来源都不能无限阻塞快来源。后续成功/失败更新同一请求快照，菜单订阅补渲染，不拼接重复分组。
- 查询返回数组通过 WeakMap 关联实际请求对象。绑定依赖请求身份而不是 query 字符串，阻止 a→b→a 或关闭后同词重开时旧响应插入新菜单；也补上 items() 返回与 render.onStart 之间到达的结果。
- 作用域包含 client、当前鉴权身份、session、topic；响应提交和菜单绑定时重新比较作用域。cookie 登录换身份通过既有 resetInputCaches 事件主动取消；onInputCachesReset 新增返回注销函数，已有调用方可继续忽略返回值，不残留卸载编辑器的订阅。scope 变更、菜单退出和卸载取消观察、清空显示、清理短等待定时器、释放未完成 items()。现有服务接口不支持传入 AbortSignal，所以底层已发起请求不宣称物理中止，迟到结果被丢弃。
- 知识库和文件失败仍按既有宿主/UI 降级；主题适配已有业务错误条目继续显示。controller 对未被适配捕获的 reject/同步 throw 分路隔离并提供 errors。

## 不变量与非目标

R02 的 EditorJSON 存储、同名不同 ID、多行/混合引用、topic 清理原样保留。候选标签不生成身份，点击后仍插入原有 kbMention/topicAssetMention/fileMention 节点。发送仍为 kb_ids/topic_asset_refs，知识库未传/空数组/选中数组三态不变；用户正文和 Context contributor 不混合。没有更改服务端权限检查、Context 执行或 #3196 的 context_refs wire。

不修改 QuickScenario、技能 slash 菜单、模型策略、KB timeout helper 的既有公共导出；不做部署、远端写入或 BIG 完成声明。

## 验证

controller 的确定性 deferred/fake clock 场景覆盖混合 ID、三种慢来源、分路失败、快速查询变化、同词重开、身份/session/topic 变更、取消、返回与菜单绑定之间迟到、hook scope 切换与卸载。实际 HomeInput/ChatInput 用既有 Tiptap 测试及新增固定来源接线测试验证；R02 的重发断言继续执行。Typecheck 检查 SDK 与 Web 消费契约，公共主入口报告与生产构建用于确认未扩大轻入口依赖。

真实浏览器手动开关菜单、真实 Hub/云电脑网络延迟及服务端集成权限不属于 mock 单测已验证范围；本项不改后端，整体验收仍由父 BIG 汇总。

### 本地验收证据（2026-10-04）

- agent-react 全套 Vitest：77 文件通过、2 文件跳过；820 测试通过、21 跳过。候选测试 12 项均通过，rich-input 20 文件/132 测试通过。
- HomeInput.send + HomeInput.voice：2 文件/7 测试通过，含混合固定来源接线及 R02 同名身份重发。
- agent-react 与 Web typecheck、变更文件 Biome lint、git diff --check、三个 SDK api:check 通过。
- agent-react build（含声明与 embed 依赖门禁）、Web build、dist:check 通过。总体积约 35.1MB/40MB 门槛；首屏静态闭包约 3.99MB，未发现门禁禁止的重库。
- 全套测试保留已有 React act 警告与记录/性能测试 skip；生产构建有既有大 chunk 提示。没有把这些提示当作验证失败，也没有借本项改动无关测试或分包。
- 最后取消监听引用清理后，候选 12 项、双侧 typecheck/lint/API/生产构建再次验证；没有远端写入、部署或 MBP 操作。
