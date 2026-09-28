# 插件配置表单与整体验收补齐

关联 #2552、#2550，承接已合并的 #2556；A #2551、C #2553 不重新拆分。

## 目标与边界

以 react-jsonschema-form 替换共享手写表单，SDK 与内置 Web 继续消费同一组件。完成最终交付提交的真实产品、沙盒、离线和性能验收后才能关闭 B 与 BIG。未准备插件沿用技术 ID/通用图标，这是原 issue 允许的展示边界；不新增 Hub 依赖。

不改变配置 REST 协议、用户 Home、revision CAS、平台发布次数和 MCP 生命周期。不扩展 daemon，不发布或更新生产部署。

## 代码设计

- `@rjsf/core` 负责对象、数组、分支和基础字段交互；分支判定使用 `@cfworker/json-schema` 的 2020-12 解释执行，避免 AJV 动态编译违反浏览器扩展 CSP。依赖随 SDK 构建交付，不访问 CDN。RJSF 的最终提交校验关闭并明确交给服务端，避免已隐藏的必填秘密被前端误判缺失。
- RJSF 接收服务端展开后的 schema。公共对象属性与 oneOf/anyOf 的交集在展示时通过 allOf 放入各分支，避免重复输入与重复 ID；原声明的最终校验继续由服务端执行。
- 支持单一基本类型及与 null 的组合、对象/数组、枚举、包内引用、oneOf/anyOf/allOf。动态属性、条件 schema、递归、元组等不能可靠呈现的结构仍给出定位错误，不降级原始 JSON。
- 已填写秘密使用随机编辑态保留标记，字段显示空密码框；标记与原始 JSON Pointer 单独保存在当前表单内。构造请求时仅允许原位置保留，标记不会作为值提交。清除与 null 分开表达。
- 数组禁止排序和复制，允许追加与删除。表单保存被删除的原始下标，编辑后仍向原位置提交 set，最后按深度和下标倒序 remove。删除尚未保存的新项不生成服务端删除操作。
- 不通过全量 formData 覆盖配置。差异转换保留未知/未改字段；分支移除和显式清除生成 remove，数组项新输入只生成叶子 set。
- 取消、切会话、错误重试与 revision 冲突继续由现有 Dialog/Selector 生命周期负责。每次成功保存都重建表单，即使 revision 未变也清空编辑态秘密。
- 弹窗使用原生 `showModal()` 顶层显示，避免 Radix 菜单的 transform 限制定位；显式 border-box 保证无全局 CSS reset 的 SDK 接入也不在手机上溢出。
- 首次准备后的列表刷新同步已打开弹窗的名称/图标，保持原编辑生命周期，不让弹窗停留在准备前的技术 ID。
- 真实删除验收暴露 #2561：`AccountSync.forget` 访问已移除字段导致 DELETE 返回 500。独立提交删除该无效访问，验证重复 forget 与会话删除后的用户配置保留。

## 验证计划

1. 回归现有配置弹窗、选择器、图标和错误恢复；新增分支专有字段、可空对象/数组/布尔、连续数组删除后追加、嵌套秘密以及标记不出请求的回归。
2. SDK、Web 和 browser-extension 类型/构建检查；桌面与移动浏览器检查重复 ID、字段标签、图片解码、横向溢出、请求内容和取消行为。
3. 隔离实例运行最终代码的 REST/SDK/Web 真实沙盒流程，记录用户隔离、文件更新、重启持久、MCP/data 不变以及断公网结果。
4. 真实共享目录与用户卷通道、1/10/50 会话冷/热读取和保存、列表不启动沙盒与聊天零额外配置 RPC，记录命令、计数和延迟。

## 验收证据（2026-09-10）

本轮代码在独立 worktree、独立 8120/18120 实例运行，镜像为 `blade-sandbox:v0.0.5`；测试用户 `plugin-2550-a/b`，没有修改生产部署。REST、沙盒与文件通道均使用真实实现。登录使用本地 mock OAuth 用户，不模拟配置存储或执行运行时。

| 验收 | 实际结果 |
| --- | --- |
| REST 全流程 | `scripts/e2e_plugin_config_acceptance.py` 42/42：无声明插件、缺配置保留选择、校验失败不落盘、秘密掩码、null、数组秘密、CAS、用户隔离、跨会话读取、原子替换、删除会话保留配置 |
| 插件自行登录 | 沙盒内示例插件读取同一 config.json，修改后自行重读登录；MCP 状态文件内容/mtime 与 data 保留，聊天历史前后相同 |
| 共享 UI | agent-react 197 测试通过，其中配置集成 29 项；覆盖数组连续删除与追加、分支专有秘密、allOf/anyOf、空字段名、nullable 对象/数组/布尔/秘密、相同 revision 清空秘密、并发与失败恢复 |
| 构建与类型 | 全 workspace build、agent-react 与 browser-extension typecheck、相关 Biome/Ruff 通过 |
| SDK/Web 浏览器 | Chrome，1280×800 与 390×780，各自保存 200；秘密输入为空、取消零写入、编辑零 activation、无重复 ID/横向溢出、图标实际解码 |
| SDK/Web 首次配置 | 独立用户新建会话，勾选后自动弹窗；保存后真实 activation 序列为 required→valid，中文弹窗名称及时更新，历史 active_branch/branches/nodes 整体保持相同 |
| 离线 UI/CSP | 浏览器阻断外域请求，SDK 额外使用 `script-src 'self'`；打开/编辑/保存没有新增 CSP 违规。SDK 已有依赖在模块加载时的能力探测单独计数 |
| 用户卷 | 真实 `DockerSandboxProvider → LocalExecutionRuntime → SandboxUserHomeChannel`，`blade-home-plugin-2550-volume` 挂载 /root；断开全部容器网络后原子写入、Bash 读取、重启持久均通过。10 次普通 Bash 执行新增 read RPC 为 0 |
| 服务重启 | bind Home 配置文件重启前后 SHA-1 相同；重新真实登录后 GET 仍为 configured，三个秘密已填标记保留 |

### 1/10/50 会话测量

本轮截图：[SDK 桌面](screenshots/plugin-sdk-desktop-dialog.png)、[SDK 手机](screenshots/plugin-sdk-mobile-dialog.png)、[Web 桌面](screenshots/plugin-web-desktop-dialog.png)、[Web 手机](screenshots/plugin-web-mobile-dialog.png)。旧截图保留为前期设计记录，不代表本轮 UI。

单位 ms，每组热路径 10 次，冷路径 5 次；p95 使用 nearest-rank。通过现有 `/api/health/docker-client-stats` 与 `/api/health/runtime` 计数，没有测试注入。Mac Docker 走 archive fallback，不能把这些数字写成 Linux daemon RPC 的结果。

| 同用户会话数 | 列表 p50/p95 | 热读 p50/p95 | 热保存 p50/p95 | 冷读 p50/p95 | 冷保存 p50/p95 | FD |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 8/10 | 14/17 | 200/208 | 336/348 | 724/765 | 46 |
| 10 | 7/9 | 14/175 | 200/722 | 310/437 | 731/999 | 45 |
| 50 | 8/9 | 14/85 | 202/207 | 328/344 | 720/723 | 45 |

20 次列表新增文件 RPC 为 0。每组 10 次热保存恰好 10 次配置文件 put_archive，5 次冷保存恰好 5 次配置写入、5 次容器启动。热路径每组 GET+PUT 共 20 次 archive 读取。冷启动安装资产的 archive 与后台 heartbeat 单独列出，不能当作配置 fan-out；10 会话热组还观测到一轮资产安装，保留真实尾延迟，不裁掉异常样本。

### 已知限制与 issue 收尾

- #2561 在本 PR 修复。外部刚停止容器时，2 秒健康缓存可能令立即执行返回失败，已另记 #2563；当前冷启动测量等待该缓存过期，窗口内失败与重试不计作成功冷样本。
- 用户卷证据覆盖真实生产文件通道，当前认证 Engine 默认解析 bind Home，没有伪造 Engine 用户卷路由来充当完整 REST 证据。
- 当前实例未配置可用模型，没有声称完成真实模型聊天的零新增配置 RPC 验收；普通 Bash 的真实计数已完成。纯 Skill 配置闸门由现有回归覆盖，没有另造完整产品插件包来冒充线上插件。
- 因上述整体验收边界，PR 对 #2552 / #2550 使用 `Related to`，不提前自动关闭。成熟表单的开发及本地可执行验证在本轮完成，BIG 的关闭仍需剩余真实链路证据。
