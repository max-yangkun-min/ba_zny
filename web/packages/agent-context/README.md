# @blade-hq/agent-context

应用拥有来源身份、权限、领域日志与消费者进度。公共核心只发布完整当前状态、登记动态来源并收集 JSON 批次。发布、订阅和读取均不启动模型；浏览器与 Node 可直接使用，无框架依赖。

```ts
const registry = new ContextRegistry(`crm:${userId}:${sessionId}`)
registry.set({id: 'page', label: '当前页面', content: '客户列表', updateFormat: 'diff'})
const batch = await registry.collect({changes: {
  after: lastConsumedCursor,
  read: after => journal.readBatch(after), // {through, source?: {id,label,content}}
}})
const contextAttachments = batch.sources.map(({updateFormat, ...source}) => ({
  ...source, ...(updateFormat ? {update_format: updateFormat} : {}),
}))
const prepared = session.prepareSend(text, {contextAttachments})
// 先把 batch 和 prepared 一起持久保存，再 sendPrepared(prepared)。
```

变化读取器返回应用摘要和截止游标；完整记录留在应用，通过已有查询工具读取。没有变化时省略 source。收集不删记录、不确认消费：ACK/入队不能推进游标。按持久输入的实际消费证据推进；失败、取消或投递未知时保留冻结请求，未消费变化留给后续输入。多消费者各自持有游标。

重试、问题恢复、LLM 重试与压缩不重新 collect；空批次也已冻结。新输入才收集新事实。来源失败抛错；不要把读取失败伪装成空值。`remove(id,label)` 发出明确移除，之后 `set` 或重新注册会保留 restore 意图。来源内容始终是完整快照，diff/去重/压缩基线由 BA 原 ContextProjector 负责。既有 SDK 的 prepareSend/send 校验资料数量、Unicode 长度与总量，超限由应用摘要或明确反馈，不静默丢数据。

`getSnapshot` 返回当前已发布静态值的独立副本，动态 readers 只在 collect 运行。`subscribe`/`getRevision` 供 UI 和查询工具观察当前状态。`register(id, read)` 返回注销函数；旧注册的注销不能移除新注册。

本地用 workspace 依赖。独立验证运行 `pnpm build`、`pnpm pack --pack-destination <目录>`；React 包一起 pack。tgz 是验证产物，不提交个人路径。正式 npm 首发需组织管理员确认建包及可信发布者配置，具体发布接线见下文；本任务不执行发布。

正式分发已接入 `scripts/prepare-sdk-publish.mjs`、`build-sdk-static-packages.mjs` 和 `.github/workflows/app-image-release.yml` 的现有构建、产物与 OIDC npm 发布步骤。两个环境包保持各自 package.json 版本（当前 0.1.0），不会被 BA 的 PACKAGE_VERSION 改写；React 包精确依赖 core 同版本，core 不被重复打入 React 包。后续环境包变化需按自身版本递增。历史源码没有这两个包时沿既有清单构建。

首次公开发布的外部前置：组织管理员创建 `@blade-hq/agent-context`、`@blade-hq/agent-context-react` 两个 npm 包，在各自 npm Trusted Publisher 配置 GitHub owner `blade-hq`、repository `blade-agent`、workflow `app-image-release.yml`（该 job 未使用 GitHub environment）。首发必须由有权限的维护者完成；随后使用既有 job 的 `id-token: write`。准备和 pack 不需要该权限；本任务没有发布授权。Apps 正式依赖需要可安装的 0.1.0，未发布前只能用固定源码对应 tgz 在隔离工程验证，不能将本机路径作为合并依赖。
