# React Grab 组件选择技术设计

## 架构概览

实现分成三个明确边界：

1. **浏览器通道**：Blade Web 直接加载 sandbox 映射端口，保留现有探测和导航 UI。
2. **项目内运行时**：`@blade-hq/app-preview/vite` 注入同源模块，调用 `react-grab/primitives` 完成命中、覆盖层和源码上下文解析。
3. **Blade 消费端**：通过严格 `postMessage` 协议接收最小选择结果，转换为智能体上下文。

静态 HTML 文件继续使用现有 `HtmlPreview`/`html-selection-script`，不与 React 运行时合并。

## 包设计

### `@blade-hq/app-preview`

公开入口：

- `@blade-hq/app-preview/vite`：导出 `bladeAppPreview()`。
- `@blade-hq/app-preview/runtime`：导出消息类型和校验函数，供 Blade Web 使用。

Vite plugin 使用虚拟模块向 HTML 注入外部 `type=module` 脚本。运行时自身从
`react-grab/primitives` 使用：

- `getElementAtPoint`
- `getElementContext`
- `isElementGrabbable`

覆盖层矩形直接读取已命中元素的 `getBoundingClientRect()`，不依赖 React Grab 的几何辅助 API。
`getElementContext(element)` 是异步调用；只映射返回值里的 `componentName`、`filePath`、
`lineNumber`、`columnNumber` 和 `selector`。

React Grab 和其浏览器依赖在包构建阶段内联进 `dist`。React 保持 peer dependency，用户项目不会安装第二份 React。

### 选择状态

运行时只维护四个状态：`idle`、`selecting`、`resolving`、`disposed`。

- `start(requestId)`：进入 selecting，注册捕获阶段的 pointer/click/keydown 监听器。
- hover：用 React Grab 命中元素并绘制一个 Blade 自有覆盖层。
- click：进入 resolving，阻止默认行为，调用 `getElementContext()`，发送结果后回到 idle。
- cancel/Escape/pagehide：统一清理监听器和覆盖层。

不监听 History API，不重放导航，不生成截图。

## 消息协议

消息 envelope：

```ts
interface BladePreviewEnvelope {
  __bladePreview: true
  version: 1
  direction: "host-to-preview" | "preview-to-host"
  action: "ready" | "start" | "cancel" | "selected" | "error"
  payload: Record<string, unknown>
}
```

固定 payload：

- `ready`：`{}`
- `start`：`{ requestId }`
- `cancel`：`{ requestId }`
- `selected`：`BladeComponentSelection`
- `error`：`{ requestId, code: "selection_failed" }`，仅用于整个选择动作失败

`requestId` 必须为 1～100 字符；tag/componentName/path/selector 分别限制为
64/200/500/2000 字符；几何值必须是有限数且在合理页面范围内。父页面只接受当前待处理
requestId 的 `selected/error/cancel`，运行时在 resolving 期间不接受第二个 start。源码解析失败不是
整个选择动作失败：此时发送不含 `source` 的 `selected`，保留 selector 和几何信息。

选择结果字段：

```ts
interface BladeComponentSelection {
  requestId: string
  tag: string
  componentName?: string
  source?: { path: string; line: number; column?: number }
  selector?: string
  rect?: { x: number; y: number; width: number; height: number }
  viewport?: { width: number; height: number; devicePixelRatio: number }
}
```

运行时不转发 React Grab 的 `snippet`、`htmlPreview`、`stackString`、`styles` 或 Fiber 对象。

## 父页面身份

默认从 `document.referrer` 解析实际父页面 origin，并要求 `event.source === window.parent`。
Vite plugin 同时允许显式配置 `parentOrigin`，供 referrer 被策略清空的部署使用。没有可确定 origin 时，
运行时不宣告 ready，页面仍能正常使用但不可选择。

Blade Web 发送时使用预览 URL 的精确 origin；接收时同时校验 iframe `contentWindow`、origin、协议版本和 payload。

## 直连预览

- 删除 `preview-proxy` 内容路由及其响应重写实现。
- `AppDevPreviewPanel` 不再因选择、浏览器探测失败或 `requires_proxy` 切换 iframe URL。
- 服务端 `probe-url`、端口租约和 `preview-url` 登记保持原契约。
- `requires_proxy` 在 UI 中只表示“响应头禁止嵌入”；不提供代理降级。
- 浏览器 `no-cors` 探测保留为诊断信号；iframe load 是浏览器侧实际加载的事实。
- 当前开发预览只支持 HTTP Blade 页面直连 HTTP sandbox 端口。未来启用 HTTPS 时，由部署层让 sandbox
  预览端点与 iframe URL 一并使用可信 HTTPS；本方案不恢复中心内容网关处理 mixed content。

## 智能体上下文

运行页选择复用现有 `blade.html_element_selection.v1` 上下文，但只填充：

- `tag`
- `selectors`
- `rect` / `viewport`
- 经过路径边界校验后的 React source location
- 组件名作为非敏感标签

Vite plugin 在 `configResolved` 时把绝对 `config.root` 和绝对 `workspaceRoot` 仅注入项目自身的本地
运行时，用于路径边界判断；跨窗口消息绝不发送这两个绝对根目录。运行时接受 React Grab 的
`file://`、绝对路径、`/@fs/` 和项目相对路径，先剥离 query/hash、统一斜杠，再以 Vite root 为边界
解析并转换为 workspace-relative 路径；不能证明位于 workspaceRoot 内的路径直接丢弃。
若 React Grab 只返回文件 basename，运行时保留该 basename 而不猜测 `src/` 路径；Blade Web 必须完成
受限工作区扫描且仅有一个同名安全源码文件时才能接受，扫描未完成或存在重名时都降级为无源码位置。

Blade Web 随后通过现有、带 bearer token 的 session 文件读取 API重新读取该相对路径，并校验：

- 不含空段、`.`、`..`、隐藏段或敏感路径段；
- 仅为 `.tsx`/`.jsx`；
- 文件存在，行列号落在真实内容范围内。

验证通过后才进入智能体上下文；不增加新的 Server API，页面回传值始终是不可信提示。

## 发布和离线

- `prepare-sdk-publish.mjs` 为 app-preview 生成 `publish/`，复制 dist、README 和许可证；发布 manifest
  不声明 `react-grab` 运行时依赖，因为它已内联，只保留 React peer dependency。
- npm 发布工作流与 agent-client/agent-react 同版本发布 app-preview。
- `build-sdk-static-packages.mjs` 生成版本化 tgz、稳定名 `app-preview.tgz`、manifest 包条目，并把安装文案
  更新为三个 Blade 包。
- tgz 验证在空目录中使用 `npm install --offline`，检查安装树不包含待下载的 react-grab 依赖，随后
  从包导入 Vite plugin/runtime 协议。
- 保留 React Grab 的 MIT license notice。

## 测试策略

只增加能抓住真实回归的测试：

- Vite dev/build 集成：虚拟模块可加载，React 19 页面可构建。
- 运行时协议：错误 origin/window/request 被拒绝；选择结果不含敏感字段。
- Web 面板：直连 URL 永不切到 `/preview-proxy`；无 bridge 时只禁用选择；既有探测仍调用。
- Server：内容代理路由消失，`probe-url` 和 `preview-url` 相关既有用例继续通过。
- 离线 tgz：包内容和安装闭包验证。

## 风险与降级

- React Grab 内部依赖 React Fiber/源码映射，框架升级可能导致 source 为空。降级结果仍包含 selector 和几何信息。
- referrer 被清空且未配置 parent origin 时只禁用选择，不影响预览。
- X-Frame-Options/CSP 禁止嵌入时只提供新窗口访问，不绕过安全头。
