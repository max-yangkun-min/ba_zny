# 实施计划

按"后端先于前端"顺序推进，每一步都可独立提交。

## 阶段一：后端存储与核心逻辑

- [ ] 1. 数据库 schema 扩展
  - 在 `server/src/blade_agent/server/auth.py` 的 `UserDB._ensure_schema()` 末尾追加 `user_api_keys` 表与两个索引（部分索引 `idx_user_api_keys_hash` 仅命中未撤销记录）
  - 验证表结构创建幂等（重复启动不报错）
  - _需求：需求 5、需求 6_

- [ ] 2. `ApiKeyStore` 实现
  - 新建 `server/src/blade_agent/server/api_keys.py`
  - 实现 `ApiKeyRecord` dataclass、`ApiKeyStore` 类（构造、create、list_active、rename、revoke、lookup_by_plaintext、touch_last_used）
  - 实现 `_generate_key()`：`secrets.token_urlsafe(24)` 生成 32 字符随机段，拼接 `sk-blade-` 前缀
  - 实现 `_hash_key()`：`hashlib.sha256(key).hexdigest()`
  - 自定义异常：`ApiKeyQuotaExceeded`、`ApiKeyNotFound`
  - _需求：需求 2、需求 3、需求 4、需求 6_

- [ ] 3. `ApiKeyStore` 单元测试
  - 新建 `tests/test_api_key_store.py`
  - 覆盖：create 生成格式、查表命中/撤销后未命中、跨用户隔离、配额上限 20、rename / revoke 权限检查、touch_last_used
  - _需求：需求 2.6、需求 4.3、需求 6_

## 阶段二：Bearer 鉴权 middleware

- [ ] 4. `ApiKeyAuthMiddleware` 实现
  - 新建 `server/src/blade_agent/server/api_key_middleware.py`
  - 仅拦截 `/api/` 前缀；白名单跳过 `/api/auth/login`、`/api/auth/oauth/*`、`/api/auth/logout`、`/api/healthz`、`/api/version`
  - Bearer token 不以 `sk-blade-` 开头时放行（让 cookie 鉴权处理）
  - 命中后注入 `request.state.blade_auth_user`、`request.state.api_key_id`，未命中或已撤销直接返回 401（区分文案 "invalid api key" / "api key revoked"）
  - 维护进程内 `_last_used_buffer: dict[str, datetime]`，记录待写入时间戳
  - _需求：需求 5、需求 6.3_

- [ ] 5. `last_used` 批量 flush 协程
  - 在 `server/src/blade_agent/server/app.py` 的 lifespan 上下文中起一个 `asyncio.create_task(_flush_last_used_loop(store, buffer, interval=5))` 后台任务
  - 协程每 5 秒把 buffer 内全部 entries 调 `ApiKeyStore.touch_last_used` 后清空；shutdown 时做最后一次 flush
  - _需求：需求 5.4_

- [ ] 6. 修改 `deps.py` 让现有依赖优先识别 API key
  - 修改 `authenticate_request()`：若 `request.state.blade_auth_user` 已被 middleware 注入，直接返回 `AuthInfo(user=..., token=None, source="api_key")`
  - 暴露 `get_api_key_store` Depends，在 `init_deps()` 中实例化 `ApiKeyStore` 单例
  - _需求：需求 5.1、需求 5.3_

- [ ] 7. 在 `app.py` 注册 middleware
  - SessionMiddleware 之后、CORSMiddleware 之前 `app.add_middleware(ApiKeyAuthMiddleware, store=...)`
  - 启动后台 flush 协程
  - _需求：需求 5_

- [ ] 8. middleware 集成测试
  - 新建 `tests/test_api_key_middleware.py`
  - 覆盖：合法 Bearer → 路由能拿到正确 user；不存在 / 已撤销 → 401 + 对应文案；cookie 与 Bearer 同时存在以 Bearer 为准；白名单路由不走 API key 鉴权；touch 后 6 秒内 last_used_at 写入
  - _需求：需求 5.1-5.5、需求 6.3_

## 阶段三：REST 路由

- [ ] 9. `routes/api_keys.py` 实现
  - 新建 `server/src/blade_agent/server/routes/api_keys.py`
  - 定义 `ApiKeyPublic`、`ApiKeyCreateResponse` Pydantic 模型
  - 实现四个端点：GET / POST / PATCH `/{key_id}` / DELETE `/{key_id}`
  - 名称校验：长度 1-50，前后 strip 后非空；超长或为空返回 422
  - 配额超限返回 409 + 业务错误码
  - POST 响应序列化处显式注释"严禁打日志"，并在 logger 配置中确认不会打入 access log
  - _需求：需求 2.6、需求 3.4、需求 6.4_

- [ ] 10. 在 `app.py` 注册新路由
  - `app.include_router(api_keys.router)`
  - _需求：需求 1_

- [ ] 11. 路由层测试
  - 新建 `tests/test_api_keys_route.py`
  - 覆盖：POST 返回 plaintext + masked 一致、GET 倒序、PATCH 空 name 422、DELETE 后 GET 不再出现、未登录全 401
  - _需求：需求 2、需求 3、需求 4_

## 阶段四：前端

- [ ] 12. API 客户端
  - 新建 `web/packages/core/src/api/api-keys.ts`
  - 定义 `ApiKeyPublic`、`ApiKeyCreateResponse` 接口与 listApiKeys / createApiKey / renameApiKey / deleteApiKey 函数（用现有 `apiFetch` wrapper）
  - 在 `web/packages/core/src/index.ts` 添加 `export * as apiKeysApi from "./api/api-keys"`
  - _需求：需求 2、需求 3、需求 4_

- [ ] 13. `ApiKeysDialog` 组件
  - 新建 `web/apps/web/src/components/settings/ApiKeysDialog.tsx`
  - 三种态：列表态（默认）、创建态（输入名称）、一次性密钥展示态
  - 使用 TanStack Query `useQuery(['api-keys'])` 拉列表；mutations 成功后 `invalidateQueries`
  - 名称 inline 编辑：点击名称变 input，按 Enter / blur 提交，Esc 取消
  - 删除：inline 二级确认（不弹新 dialog）
  - 复用 `copyToClipboard` 工具 + sonner toast；复制图标 2 秒内变 ✓
  - 沿用 `MemoryCreateDialog.tsx` 的 fixed overlay + 卡片 + 关闭按钮结构
  - _需求：需求 2、需求 3、需求 4_

- [ ] 14. `HeaderActions` 菜单接入
  - 修改 `web/apps/web/src/components/layout/HeaderActions.tsx`
  - 在"设置"与"我的记忆"之间插入"API Keys"菜单项
  - 组件内 `useState` 管 `apiKeysOpen`，render `<ApiKeysDialog open onOpenChange />`
  - _需求：需求 1_

## 阶段五：手动验证与文档

- [ ] 15. 端到端手动验证
  - 在 Web 中创建 key、复制、用 `curl -H "Authorization: Bearer sk-blade-..." http://localhost:8020/api/sessions/` 验证能拿到该用户会话
  - 重命名后列表更新；删除后再请求返回 401 `api key revoked`
  - 同时 cookie 登录 + 错误 Bearer：返回 401（验证 Bearer 优先）
  - 创建 20 个 key 后第 21 个被拒
  - _需求：需求 2-5_

- [ ] 16. 更新文档
  - 在 `README.md` 或 `docs/DEVELOPMENT.md` 增加一节"通过 API key 调用 Blade Agent"，给出 curl 示例
  - 不需要更新 CLAUDE.md（新功能不改变开发约定）
  - _需求：需求 5_
