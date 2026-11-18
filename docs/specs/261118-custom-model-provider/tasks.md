# 实施计划

## 1. Store owner 化

- `RuntimeModelSettingsStore` 的 `has_saved_config` / `load_settings` / `save_settings` / `_read_raw` 增加 `owner` 关键字参数，默认 `PLATFORM_USER_ID`
- 确认 `admin_model_config.py`、`admin_model_probe.py` 现有调用点无需改动
- 补 owner 隔离测试：管理员配置与两个用户配置互不影响
- _需求：6.1、6.2_

## 2. 用户级模型配置路由

- `admin_model_config.py` 的路由依赖改为注入式 owner，管理员路由注入 `PLATFORM_USER_ID`
- 新增 `/api/users/me/model-config/*` 平行路由，owner 取 `auth.user_id`
- 用户级限制：不可写 `admin_default_model_id`、不可引用他人 provider、providers ≤ 8、models ≤ 50
- `_catalog_auth` 增加 `personal_key` 分支，从 Go 内部接口取密钥明文
- 用户级 `probe-suite` / `test` / `candidates` 接入
- _需求：2.5、5.2、5.3、7.3_

## 3. 执行链路合并

- 删除 `internal_runner.py:393-402` 的 `personal_key` 提前返回
- `personal_models.resolve_profile` 改为读 `RuntimeModelSettings` → `merge_model_config` → `create_profile`，并置 `model_capabilities_resolved=True`
- 保留 `model_auth_mode="personal_key"` 与 Go 受限传输
- 补测试：思考参数、关闭方式、推理回退、多模态、采样参数进入 provider spec
- _需求：3.1-3.4、4.1-4.3、6.1_

## 4. 目录响应对齐

- `runtime_config.go` 的 `appendPersonalModels` 改为向 Python 请求该 owner 的模型选项
- Python 侧提供 `/internal/runner/model-options`，复用 `_build_runtime_models_config` 的判定口径
- 补测试：`thinkingAvailable` / `reasoningLevels` / `supportsImage` 与用户配置一致
- _需求：1.6、2.6、6.1_

## 5. 模型标识统一

- 删除 `personal::`：`personal_models.py:17`、`userprefs/personal_models.go:5`、`personalmodels/store.go:19`
- 改五处前缀判断为按 owner 查配置
- 个人模型 ID 改为 `make_model_config_id(provider_id, model_id)`
- 下线 `/api/users/me/personal-models` 四个接口（`go_schema.py:735-757`、`server.go:243-246`）
- 保留 `/api/users/me/personal-models/{id}/key`，键改为 `providerId`
- _需求：8.1-8.4_

## 6. 设置页简单配置

- `PersonalModelsPanel` 改为服务商列表：服务地址、模型名、最大回复长度、是否支持图片
- 每行增加「完整配置」按钮，导航 `/settings/models/:providerId`
- 保存写用户级配置 + 密钥
- 补测试：保存后目录刷新、无 key 场景、图片开关落库
- _需求：1.1-1.6_

## 7. 完整配置页

- 新增路由 `/settings/models/:providerId`
- `ModelConfigPanel` 抽出 API client 注入点
- 页面组合 `ModelCatalogSidebar` + `ModelEditor` + `ModelInspectorPanel`
- providerId 不属于当前用户时显示不存在
- 补测试：深链、越权、保存后目录刷新
- _需求：2.1-2.6_

## 8. 内置插件

- 新建 `builtin/plugins/model-settings/`：`plugin.json`、`mcp.json`、`server.py`、`tools.json`、`ui/config.html`
- 清单对齐 `knowledge-library`，不新增 BA 扩展键
- 内置注册：会话默认可用、内置 server 源、脚本路径注册
- 四个工具：`list_providers`、`test_connection`、`save_provider`、`open_setup`
- `save_provider` 写库前必须过连通性校验
- 不提供删除工具
- 补测试：校验失败不写库、密钥生效、工具列表不含删除
- _需求：5.1-5.6_

## 9. 卡片与端到端验证

- 确认 `ToolUiCardView` 渲染 `ui://model-settings/config` 无需改动
- 端到端：真实存储 + runner + 工具路由 → 配置 → 对话 → 思考档位可见 → 请求带思考参数 → 回到时间线
- 验证完整配置页与对话卡片写同一份存储
- _需求：全部_

## 10. 交付

- PR 描述写明非目标：不做删除工具、不动 `/connectors`、不放开公网地址限制、不做通用插件 capability 机制
- 逐 commit 记录验证命令与结果
- spec 补充实现记录与最终验收结果
