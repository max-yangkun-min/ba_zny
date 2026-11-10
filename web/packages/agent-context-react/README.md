# @blade-hq/agent-context-react

React 薄适配，复用 `@blade-hq/agent-context`；React 是 peer dependency。Provider 使用宿主持有的 registry，不建立网络连接。

```tsx
const registry = new ContextRegistry(`app:${userId}:${sessionId}`)
function Page() {
  useContextSource({id:'page', label:'当前页面', content:'客户列表', updateFormat:'diff'})
  return <CustomerList/>
}
<ContextProvider registry={registry}><Page/></ContextProvider>
```

Hook 在 commit 后更新完整状态，卸载显式 remove；同一来源重新挂载会 restore，StrictMode 不追加业务日志。每个来源 ID 只交给一个组件拥有。账号或消费者切换时使用新的 registry，并让 Provider 子树重新挂载。环境更新不会触发模型；发送方通过 `useContextRegistry()` 取得实例，按 core README 收集、冻结和持久投递。业务成功记录由应用后端持久日志提供。

`pnpm build` 后 `pnpm pack --pack-destination <目录>` 生成独立产物；需要同时安装同版 core。正式发布前需为新包配置组织 npm 可信发布者，本任务不执行 npm 发布。
