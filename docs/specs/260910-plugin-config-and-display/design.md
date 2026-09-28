# 插件 JSON Schema 配置、用户钥匙串文件与显示名称/图标

对应：#2550（BIG 父项）、#2551（A 配置契约与文件交付）、#2552（B 表单与整体验收）、#2553（C 名称与图标）。
设计基线：`58bf9cf216fb04ddafc31432ad2d3149b691466b`。

## 1. 需求

### 1.1 配置声明与交付

1. 当插件包内存在 `cn.com.bladeai.agent/config.schema.json` 时，那么平台应该把该文件当作该插件的配置契约，并用标准 JSON Schema（Draft 2020-12）解释它。
2. 当插件包内没有该文件时，那么平台应该沿用既有行为，不呈现任何配置入口，激活结果与当前一致。
3. 当调用者请求某会话某插件的配置时，那么平台应该返回 schema、去除秘密后的可编辑数据、已填秘密的 JSON Pointer 列表、当前 revision 与按实例路径表达的校验错误。
4. 当调用者提交配置修改时，那么平台应该先合成完整配置、按 schema 标准校验，校验通过才落盘；校验不通过时返回可定位错误且不改动已有文件。
5. 每次提交比较 `expected_revision` 与实际 revision；不一致则返回冲突。`null` 表示预期文件不存在，也参与比较，不能绕过并发保护。
6. 当配置文件不存在时，那么平台应该把它当作"尚未配置"，而不是空配置；`required` 与"字段非空"由 schema 表达，`default` 不使字段自动变成已配置。

### 1.2 存储

7. 那么用户配置的唯一权威位置应该是该用户 Home 下的 `~/.plugin/<plugin_id>/config.json`；平台不按会话复制，`data/` 归插件所有。
8. 当配置被写入后时，那么同一用户的其他会话应该读到同一份内容；不同用户之间不得互相可见。
9. 那么配置写入应该通过会话运行时的真实文件通道落到该用户 Home，不得写到宿主上不与该用户卷对应的同名目录。
10. 当写入中途失败时，那么原有文件内容应该保持可用，不得留下半截文件。

### 1.3 激活与状态

11. 当激活一个声明了配置但配置未就绪的插件时，那么平台应该保留本次选择、准备好包与 Skill 投影，但不建立该插件的 MCP 连接，并回报配置未就绪。
12. 当列出会话插件时，那么平台不应该为了配置状态下载整包、启动沙盒或递归扫描 Home；未检查的插件回报"未检查"而不是"已配置"。

### 1.4 显示名称与图标

13. 那么插件显示名称与技术 ID 应该是两个字段；路径、授权、缓存、激活与工具归属始终使用技术 ID。
14. 当 `plugin.json` 的 `extensions["cn.com.bladeai.agent"]` 声明 `display_name` 与 `icon` 时，那么平台应该通过已鉴权的资源接口把包内图标交给 SDK。
15. 当显示名称或图标缺失或损坏时，那么平台应该回退到技术 ID 与共享通用图标，且不阻塞插件的配置与使用。

## 2. 契约

### 2.1 包内声明

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "demo-login",
  "extensions": {
    "cn.com.bladeai.agent": {
      "display_name": "示例登录插件",
      "icon": "icon.png"
    }
  }
}
```

- 官方 `plugin.schema.json` 顶层不变，不新增私有顶层字段；`extensions` 内容按官方说明归实现方解释。
- `icon` 是包内相对路径，只接受 PNG / JPEG / WebP 位图，单文件上限 256 KiB。
  SVG 需要单独的交付语义（不能内联执行、不能加载外部资源），本期明确不支持，
  按无效图标回退通用图标。
- 配置文件：`cn.com.bladeai.agent/config.schema.json`，与既有 `cn.com.bladeai.agent/mcp-auth.json` 同目录约定。

### 2.2 用户配置

- 容器内绝对路径：`/root/.plugin/<plugin_id>/config.json`（`/root` 即该用户 Home 的挂载点）。
- 内容：完整 JSON object，保留类型与嵌套结构；平台不写任何平台私有字段。
- revision：`sha256:<hex>`，对落盘字节取哈希；文件不存在时为 `null`。

### 2.3 REST

会话 ACL（`_get_owned_session`）下的两条路由：

```
GET  /api/sessions/{session_id}/plugins/{name}/config
PUT  /api/sessions/{session_id}/plugins/{name}/config
```

GET 响应：

```json
{"plugin": "demo-login", "config": {
  "state": "not_required|required|configured|error",
  "reason": null,
  "schema": { "...": "..." },
  "values": { "login": {"username": "a"} },
  "write_only": ["/login/password"],
  "revision": "sha256:...",
  "errors": [{"path": "/login/username", "message": "..."}]
}}
```

PUT 请求：

```json
{"expected_revision": "sha256:...",
 "set": [{"path": "/login/password", "value": "s3cret"}],
 "remove": ["/login/token"]}
```

语义：

- `path` 是 JSON Pointer；支持对象键、数组下标和逐叶子追加。数字对象键仍按 schema 解释为对象键；空键用 `/`，`~` 和 `/` 使用标准转义。
- 先应用 `set` 再应用 `remove`，最后校验完整配置。含秘密的数组应按叶子修改，整体替换须由调用方提供完整值。
- `set` 里未出现的字段保持原值（保留语义），未提交的秘密继续保留；`remove` 显式删除。
- `null` 是一个合法值，不是删除。
- 掩码字符串不是秘密：平台从不回显秘密，也就不存在"把掩码当秘密写回"的路径。

PUT 响应与 GET 相同结构（写后重新计算状态）。失败：

| 场景 | 状态码 | 说明 |
| --- | --- | --- |
| revision 冲突 | 409 | detail 含当前 revision |
| schema 校验失败 | 422 | detail 含逐条 `{path, message}`，不含秘密输入 |
| 插件包未准备 / 无 schema | 404 | |
| 用户 Home 通道不可用 | 503 | |

### 2.4 配置状态

| state | 含义 |
| --- | --- |
| `not_required` | 包内没有 `config.schema.json`，沿用原行为 |
| `required` | 有 schema，但配置文件缺失或校验不通过 |
| `configured` | 有 schema，且当前文件通过标准校验 |
| `error` | schema 本身不可读/不受支持，或文件通道失败 |

列表接口新增 `config` 字段，取值为 `not_required | unchecked | required | configured | error`。列表只读本地已知事实，不做文件读取，因此未检查时为 `unchecked`。

## 3. 实现

### 3.1 模块

```
host/src/blade_agent/host/resources/plugin_config.py
  PluginConfigError / PluginConfigConflict / PluginConfigUnsupported
  load_config_schema(package, *, cap)      → (schema, digest) | None
  ConfigSchemaProblem                      → 可定位的不受支持写法
  mask_secrets(schema, values)             → (values_without_secrets, filled_pointers)
  PluginConfigService                      → state / update
  PluginConfigChannel(Protocol)            → read_bytes / write_atomic
```

- `fetch.py` 增加 `read_package_json`，与 `plugin_mcp._read_json` 共用同一份包内读取实现（no-follow + 路径包含 + 大小上限）。
- Engine 注入 `channel_for(session_id)`：会话运行时的 `FileSystem` + `CommandRunner`，路径用容器绝对路径。daemon 会话不支持（与既有 `PLUGIN_MCP_UNSUPPORTED_RUNTIME` 一致，插件本身已不在 daemon 上运行）。
- 配置读写的独占：`SessionIndex` 增加按用户的跨进程文件锁（`<workspace>/.plugin-mutations/user-<hash>`），复用 `SessionSkillMutationCoordinator`，粒度是 (user, plugin)。
- 原子发布：同目录写 `.config.json.<rand>.tmp` 后 `mv -f` 覆盖，任一步失败则删除临时文件并保留旧内容。

### 3.2 schema 解析与校验

- 只用 `jsonschema.Draft202012Validator`；`$schema` 声明其他 draft 时明确报错。
- `$ref` 解析：以合成的 `https://blade-plugin.invalid/<plugin>/cn.com.bladeai.agent/config.schema.json` 为基准，只读取包内文件；外部引用不访问网络。跨文件的相对引用使用被引用文件自己的解析基准。
- 引用展开为前后端共用的离线 schema，保留引用旁的约束；最多 4096 个展开节点、深度 64，递归/过深/过大声明明确报错。展开前后都做标准 schema 校验。
- 校验在 `asyncio.to_thread` 中执行；validator 按插件 ID、包路径与发布 digest 缓存，秘密不进缓存。列表冷读取移到工作线程，不占用事件循环。
- 发布以及文件锁获取/释放等待底层操作真正结束再传播取消，避免取消请求释放锁后旧写入仍覆盖新配置。
- 插件投影归属和配置就绪分开：`plugin_skill_names` 保留完整归属；`pending_plugin_config` 驱动主对话及子智能体的提示词过滤。无声明或已配置才继续首次 MCP 准备。

### 3.3 秘密处理

- `writeOnly: true` 是按 JSON Schema 标准关键字解释的**平台呈现语义**，不是校验器自动保护；平台自己实现"不回显"。
- 回显时按 schema 结构递归收集对象节点的秘密字段名（跟随 `$ref`/`allOf`/`anyOf`/`oneOf`/`properties`/`items`），命中即从返回值中删除。收集是保守的：宁可多删（分支同名）也不漏删。若某个 `writeOnly` 出现在平台无法静态定位到 `properties.<name>` 的位置（例如 `patternProperties`/`additionalProperties`/`contains`/`unevaluatedProperties` 的直接子 schema），GET 返回 `state=error` 并给出该位置，而不是冒险回显。
- 校验错误、日志、状态响应中不出现用户输入的秘密值。

### 3.4 表单支持范围

平台共享表单（`agent-react`）使用 react-jsonschema-form 与 `@cfworker/json-schema`（2020-12），按同一 dialect 支持下列构造，其余明确报错：

- 类型：`string` / `number` / `integer` / `boolean` / `null` / `object` / `array`
- `properties`、`required`、`items`、嵌套对象与数组、枚举（`enum`/`const`）
- `writeOnly`（密码框 + 已填标记）、`title`、`description`；不自动填入 `default`
- 同一份声明内的 `#/` `$ref`
- `oneOf` / `anyOf` 选择分支，支持分支独有字段；`allOf` 由库合并展示。公共字段放入各分支的交集，避免重复控件。
- 约束：`minLength`/`maxLength`/`pattern`/`minimum`/`maximum`/`minItems`/`maxItems`
  作为表单提示与逐字段错误落点，最终判定以服务端校验为准

不支持：`not`/`if`-`then`-`else`/`patternProperties`/`additionalProperties`
（schema 形式）/`$dynamicRef`。包内文件 `$ref` 由服务端先展开。表单遇到不支持的构造时给出可定位原因并收起
编辑入口，不降级成手写 JSON、不静默丢字段。

提交语义严格对齐服务端：表单比较编辑前后的叶子路径，只提交变化；
`writeOnly` 字段只在用户重新输入时提交，显式「清除」才转成 `remove`。含 `writeOnly`
的数组按项逐路径提交，记录删除前的原始下标，先 set 再倒序 remove；禁用排序与复制，保留剩余项未回显的秘密。

服务端返回的 `schema` 与校验、掩码使用同一份引用展开结果。支持单一类型与 null 的组合（包括对象、数组与布尔）；多种非 null 类型、非文本秘密、递归与 prefixItems 明确报错。
差异构造、秘密保留及本轮验收见 [表单补齐设计](rjsf-completion.md)。

### 3.5 显示名称与图标

- `ResourceRuntime._plugin_display(store, name)` 从已准备包的 `plugin.json` 读
  `extensions["cn.com.bladeai.agent"]`，产出 `display_name` / `icon`（相对路径），
  并按包 digest 缓存（含解析好的图标字节）。
- 列表 DTO 新增 `display_name: str | null` 与 `icon: str | null`（不透明内容 token，
  包更新即变化）。图标声明存在但文件缺失/损坏/类型不支持时 `icon` 为 `null`，
  前端直接用通用占位，不为注定 404 的请求白跑一趟。
- 图标经 `GET /api/sessions/{session_id}/plugins/{name}/icon` 以已鉴权二进制返回，
  `Content-Type` 由包内文件魔数判定。SDK 用 `BladeClient` 拉 blob 并
  `URL.createObjectURL`，卸载时 `revokeObjectURL`；不依赖 `<img src>` 自动携带 bearer。
- 展示逻辑只有一份：`agent-react` 的 `SessionPluginIcon` / `sessionPluginLabel`，
  内置 Web 与 SDK 用户共用。
- **未准备插件本期只有技术 ID 与通用图标**：Hub 侧的轻量展示元数据（`InstalledItem.extras`）
  尚未有可核实的契约，BA 不消费未交付字段、也不为装饰下载整包。已核实的事实与
  待补的跨仓库任务记录在 PR 说明中。

## 4. 安全

- 插件是受信并可以读取凭据的，因此配置文件必须对插件所在沙盒可见；平台保留跨用户隔离、会话 ACL 与既有鉴权。
- 平台不把秘密放进聊天、记忆、状态响应或日志，不建设秘密代理。
- 图标读取走包内相对路径 + 包含检查 + 大小上限，不跟随符号链接。
- `display_name` 只用于展示，不参与任何路径、授权或调用。

## 5. 测试策略

- 内置示例插件 `demo-login`（MCP + Skill + 配置声明）是整条链路的活样板：它自己读
  `~/.plugin/demo-login/config.json`、自己派生并缓存会话，配置指纹变化即重新登录，
  平台不重启 MCP。它的声明同时被前端契约测试当作真实输入（`formSupport` 必须为空）。
- 单元：schema 读取与拒绝、`$ref` 越界、writeOnly 掩码（含分支同名、嵌套数组）、revision CAS、并发提交、写失败保留旧文件、空文件与损坏 JSON。
- 接口：GET/PUT 的四种 state、409/422/404 映射、错误响应不含秘密。
- 前端：选择器与表单的渲染、秘密不回显、取消/失败重试、切会话迟到结果、图标失败占位。
- 端到端（`prod90`）：真实沙盒 + 真实用户 Home，Bash 中重新打开文件看到更新，激活不发聊天消息、不重启 MCP。
  逐条结果见 PR #2556 与 #2551 / #2552 / #2553 的验收评论。
- 浏览器：`web/e2e-sdk/plugin-config-acceptance.mjs` 在最小 SDK 页面上产出桌面/移动截图，
  存在 `screenshots/` 下（列表用中文显示名与包内图标；弹窗按分支给必填、秘密只显示"已填写"）。

## 6. 本期不做

不做 OAuth 改造、不托管 `auth.py`、不注入 env、不统一 token 刷新、不做凭据代理/多账号/全局钥匙串中心、不扩展 daemon、不重做 Home、不自动重启 MCP、不清理插件缓存、不导入历史密码、不自动升级插件、不改技术 ID。

## 7. PR 复审验证（2026-09-10）

- 本地相关 Python 回归 258 passed / 1 skipped（Linux 专属发布用例在 macOS 跳过）；agent-react 190 passed；全 workspace typecheck、公共 API 报告、Ruff、Biome 通过。
- 最新共享组件在 1440x900 / 390x780 Playwright 页面验证了图片实际解码、保存后秘密输入重置、无水平溢出；本轮浏览器使用模拟 REST，仅作为 UI 回归，不冒充真实产品端到端验收。
- 修复首次保存 CAS、取消期间锁泄漏/发布越序、包内引用、缺配置 Skill 提示、可选 schema 初次发布、数组叶子追加、空/转义/数字对象键、配置弹窗迟到响应与冲突后的表单重置。
- 配置通道统一排除 daemon/native 两种远端运行时，避免向非沙盒运行时交付 `/root/.plugin` 路径；专项回归覆盖两个类型。
- 图标缓存按 BladeClient 和会话隔离，图片解码失败使用占位；HTTP 固定 URL 使用 private/no-cache，避免包更新后浏览器仍命中旧图片。服务端展示缓存包含包路径，防止不同会话同 digest 命中彼此的本地包。文件读取使用非阻塞打开，FIFO 不会挂住工作线程。
- 本地真实 Docker 文件通道，Ubuntu 24.04、断网、两容器共享 Home，每种挂载 20 次约 2 KiB 发布：

| Home | 发布 p50 / p95 | 另一容器读取 p50 / p95 | 每次发布调用 |
| --- | --- | --- | --- |
| bind mount | 25.65 / 42.02 ms | 1.79 / 3.94 ms | 2 exec + 1 put_archive |
| 命名卷 | 29.92 / 35.07 ms | 2.11 / 3.51 ms | 2 exec + 1 put_archive |

使用生产 `SandboxUserHomeChannel` 和 `DockerFileDaemonMixin` 的 archive fallback，命令由测试适配器直接 Docker exec 执行；不是完整 Engine/REST 性能。两容器可见性、重启持久性和无残留临时文件通过，测试容器/命名卷均已清理。
历史 prod90 的 1/10/50 会话证据属于此前提交，不能称作本次最终提交的 E2E；内置 Web 实际登录链路与完整最终提交 E2E 仍待验收，#2552 与父 #2550 保持跟踪。
