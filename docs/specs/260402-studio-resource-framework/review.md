# studio-resource-framework 审查结论

## 1. 已定位并修复的缺陷

- web/apps/web/src/components/studio/knowledge/KnowledgePage.tsx
  - 问题：详情面板始终固定使用 MOCK_KNOWLEDGES[0]，未绑定 selectedId。
  - 修复：按 selectedId 重新查找当前资源，回退到首项。

- web/apps/web/src/components/studio/ResourceListDetailLayout.tsx
  - 问题：列表筛选/变更后若 selectedId 不在 filteredItems 内，右侧仍显示旧详情。
  - 修复：新增可见性检测与副作用：当当前选中项不在可见列表时自动收敛到首项。

## 2. 安全

- 未发现可直接利用的注入路径（id 使用 encodeURIComponent 拼接；无 dangerouslySetInnerHTML）。
- 未发现明显敏感信息泄漏点；Mock 数据中的 token 文案未使用真实凭据。
- 建议：api/registry.ts 的后续真实接入中补齐后端鉴权一致性与错误码映射策略（当前版本仅复用通用 fetch 封装）。

## 3. 性能

- 未发现 N+1 查询、无不受控轮询。
- ResourceListDetailLayout 的本地搜索为 O(n) 过滤，短列表无明显问题；如接入大规模列表建议服务端分页/搜索。
- 未发现可见的内存泄漏或重复创建重对象的热路径。
