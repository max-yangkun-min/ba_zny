# Skill 编辑器审查结论（260402-skill-editor）

## 已修复问题

1. [高][安全/接口一致性] `server` 路由与前端前缀不一致导致功能失效  
   - 现象：后端新增 `server/src/blade_agent/server/routes/registry.py` 只注册 `/api/registry/...`，前端 `REGISTRY_PREFIX` 仍为 `/api-registry`。  
   - 结果：生产环境前端会在 `/api-registry` 下命中错误路径，资源面板、详情和可视化加载失败。  
   - 处理：`registry.py` 现已同时支持 `/api-registry/*` 与 `/api/registry/*` 两条入口，兼容新旧链路。

2. [中][安全] 上游敏感字段脱敏范围过窄  
   - 现象：`_mask_secrets_json` 仅匹配 `secrets_json`，未覆盖 `password/token/api_key/private_key` 等常见凭据字段。  
   - 结果：数据库/知识库等资源配置中的敏感值可被直接返回到前端。  
   - 处理：增加对常见密钥字段的脱敏命中集合并统一掩码返回。

3. [中][内存/事件泄漏] 详情面板拖拽监听未在卸载时清理  
   - 现象：`DetailPanel` 在拖拽未结束时组件卸载，会残留 `pointermove/pointerup` 监听。  
   - 结果：高频拖拽场景可能触发无效监听累计，造成内存与回调抖动。  
   - 处理：新增 `useEffect` 清理函数统一移除监听器。

4. [低][健壮性] 资源字段边界转换  
   - 现象：`registry.ts` 在 `tags`、`config_json` 与列表响应类型上缺少防御性处理。  
   - 结果：当上游返回异常形态（如 tag 非字符串、列表响应为空、config 解析为数组）时会抛异常。  
   - 处理：`parseResourceTags`、`parseResourceConfig` 与 `createResourceApi.list/get` 已补齐类型防御。

## 剩余观察

5. [中][性能] 缺少分页参数  
   - `registry` 所有列表接口无分页参数，后端返回数据规模过大时 UI 首次渲染仍可能卡顿。建议在后续任务中加入 `page/limit` 与前端虚拟滚动。
