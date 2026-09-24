/**
 * 富输入子入口（`@blade-hq/agent-react/rich-input`）：Tiptap 编辑器、@ 提及、`/` 菜单、
 * 语音、模型选择等只给内置 Web 与浏览器插件用的输入能力都住在这个入口。
 *
 * 约束：这里的依赖闭包不得被主入口或 `<blade-chat>` 的 IIFE 入口静态引用——IIFE 会把
 * 能到达的模块全部内联（动态 import 也一样），重依赖一旦被引到就会进 blade-agent.js。
 * `scripts/check-embed-deps.mjs` 在 build:embed 时检查。
 */
export { useHostCatalog } from "./use-host-catalog"
export type { HostCatalogKind, HostCatalogState } from "./use-host-catalog"
