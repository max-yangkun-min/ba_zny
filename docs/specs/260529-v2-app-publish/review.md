# 技术设计审查

## 问题 1：V2 发布端口池与 V1 deploy 端口池直接冲突

**严重程度：高**

**问题描述：** design §5.3 声称 `23001..25000` 避开了 V1 端口池，但现有 V1 `VibeCodingConfigStore` 正在把 `23001..25000` 作为 deploy 端口池。V2 只扫描 `blade.deploy=true` label 无法看到 V1 的 SQLite deploy_port 或 compose 容器，因此会把 V1 已占用端口重新分配给 V2，导致 Docker 创建失败或访问串扰。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:134`：V2 计划在 `23001..25000` 取空闲端口。
- `docs/specs/260529-v2-app-publish/design.md:138`：设计误称只需避开 V1 vibe 调试端口 `21000–23000`。
- `host/src/blade_agent/host/vibe_coding/store.py:36`-`host/src/blade_agent/host/vibe_coding/store.py:39`：V1 test 端口为 `21000..23000`，deploy 端口为 `23001..25000`。
- `host/src/blade_agent/host/vibe_coding/store.py:220`-`host/src/blade_agent/host/vibe_coding/store.py:257`：V1 deploy 端口从 SQLite `vibe_coding_config.deploy_port` 分配，不写 Docker label。

**建议：** V2 必须换到不与 V1 和 sandbox 重叠的新端口段，或复用/扩展一个统一端口分配器，同时把 V1 deploy_port、sandbox_port_pool、Docker 实际监听端口都纳入冲突检测。不能只依赖 V2 label。

## 问题 2：`deploy()` 先下线再分配会破坏重发复用端口

**严重程度：高**

**问题描述：** design 同时要求重发复用同会话旧端口，但 `DeployManager.deploy()` 职责写成“先 `undeploy(session_id)`，分配/复用端口”。如果 `undeploy` 删除了同会话旧容器，随后纯 label 分配已经读不到旧 `blade.app.host_port`，无法稳定复用端口。并发情况下，旧端口还可能被另一个发布抢走。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:133`：同会话已有部署容器时复用其 `blade.app.host_port`。
- `docs/specs/260529-v2-app-publish/design.md:144`：`deploy()` 设计为先 `undeploy(session_id)`，再分配/复用端口。
- `docs/specs/260529-v2-app-publish/design.md:145`：`undeploy()` 会停止并删除该会话部署容器。

**建议：** 替换流程应先读取旧容器端口并在同一个临界区内保留该端口，再创建新容器；或者引入持久端口租约。失败时还要定义旧容器是否保留、回滚还是明确中断，避免用户线上应用被先删后发失败。

## 问题 3：纯 label 分配不是可靠端口真相源

**严重程度：高**

**问题描述：** 设计把 `blade.app.host_port` label 作为端口占用真相源，但 label 只能代表 V2 容器的意图，不能代表宿主端口真实可用性。它覆盖不了 V1 deploy、手工启动的进程、其他 Docker 容器，也覆盖不了“分配后、容器创建前”的并发窗口。进程内 `asyncio.Lock` 只保护单 server 进程，无法保护多 worker、多实例、重启后的并发发布。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:115`：设计称 `blade.app.host_port` 是端口占用真相源。
- `docs/specs/260529-v2-app-publish/design.md:131`-`docs/specs/260529-v2-app-publish/design.md:135`：分配算法只扫描 `blade.deploy=true` 容器并用进程内锁。
- `server/src/blade_agent/services/sandbox_port_pool.py:102`-`server/src/blade_agent/services/sandbox_port_pool.py:167`：现有 sandbox 端口池使用 SQLite 事务、持久分配，并在分配时排除实际不可用端口。
- `server/src/blade_agent/services/sandbox_port_pool.py:14`-`server/src/blade_agent/services/sandbox_port_pool.py:16`：sandbox 端口池为 `30000..30499`，与 V2 label 方案是独立机制。

**建议：** 端口分配应至少做真实端口可用性探测，并用跨进程持久锁或 SQLite 事务保留租约。若坚持 label 为发布状态真相源，也不应把 label 作为唯一端口分配真相源。

## 问题 4：硬链接快照会让线上应用写回开发态 workspace

**严重程度：高**

**问题描述：** design §6.1 允许用 `cp -a`/硬链接快照加速，同时部署容器以 `rw` 挂载 release 目录。`cp -al` 形成的硬链接共享同一个 inode；线上应用如果写入已硬链接的文件，会修改开发态 workspace 中同一个 inode，违反“发布后继续修改工作区不影响已上线应用”，也会让线上运行日志、构建产物或 SQLite 文件反向污染开发态。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:121`：release 快照目录以 `rw` 挂载到部署容器。
- `docs/specs/260529-v2-app-publish/design.md:156`：快照可优先用硬链接快照。
- `server/src/blade_agent/services/vibe_coding.py:357`-`server/src/blade_agent/services/vibe_coding.py:371`：V1 当前用 `shutil.copytree` 做真实拷贝，且排除依赖目录。

**建议：** 不要用硬链接作为默认快照。若需要性能优化，可用 reflink（copy-on-write）并检测文件系统支持，或先真实拷贝再只读挂载应用代码，把可写目录单独挂载到 release 内新目录。

## 问题 5：默认包含 `node_modules` / `.venv` 有性能和正确性风险

**严重程度：中**

**问题描述：** 设计认为同 sandbox 镜像下搬运依赖“可安全”，但 `.venv`/`node_modules` 可能包含绝对路径、native addon、postinstall 生成文件、平台缓存和大量小文件。即便同镜像同架构，依赖目录也可能绑定开发态路径或环境变量，迁移到 release 后启动失败。性能上，默认全量复制依赖会显著放大发布耗时和磁盘占用；如果用硬链接，又叠加问题 4 的数据串改风险。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:77`：设计规定 `node_modules` / `.venv` 默认包含，并认为可安全搬运。
- `server/src/blade_agent/services/vibe_coding.py:349`-`server/src/blade_agent/services/vibe_coding.py:354`：V1 明确默认排除 `node_modules`、`.venv`、`__pycache__`。
- `host/src/blade_agent/host/sandbox/docker.py:89`-`host/src/blade_agent/host/sandbox/docker.py:96`：sandbox 把 HOME 指到 `/workspace/.home`，用户级缓存和安装也会落在 workspace 内，默认全量包含会把大量缓存一起发布。

**建议：** 默认策略应偏向可控产物：推荐 `include` 明确产物目录；未声明时至少排除缓存目录，并对 `node_modules`/`.venv` 设大小阈值或显式 opt-in。若要保留依赖，需要在设计中说明路径可迁移性验证、大小限制和超时/进度反馈。

## 问题 6：Blade OS 401 降级会吞掉真实鉴权配置错误

**严重程度：高**

**问题描述：** design §9 说 blade-os 未升级时 install 返回 401 就当未配置优雅降级。但 401 也可能表示 cookie/session 失效、服务 token 配错、环境变量不一致、反向代理剥离 Authorization 等真实鉴权失败。按“所有调用 try/except 不抛”会把这些错误静默吞掉，用户只看到发布成功但桌面没有图标，运维也很难发现配置错误。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:181`：Blade OS 所有调用 try/except，错误不抛。
- `docs/specs/260529-v2-app-publish/design.md:233`：未升级返回 401 时当作未配置优雅降级。
- `/Users/yangliu35/code-space/blade-os/backend/app/api/deps.py:34`-`/Users/yangliu35/code-space/blade-os/backend/app/api/deps.py:47`：缺 cookie 或 session 过期返回 401。
- `/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:141`-`/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:146`：当前 install 依赖 `get_current_user` 和 `require_csrf`。
- `/Users/yangliu35/code-space/blade-os/backend/app/api/deps.py:78`-`/Users/yangliu35/code-space/blade-os/backend/app/api/deps.py:84`：缺 CSRF 返回 403，不是 401。

**建议：** 区分“未配置”和“配置了但鉴权失败”。只有 `BLADE_OS_BASE_URL` 为空才视为未配置；如果配置了 base URL 和 token，401/403 应作为图标同步失败显式返回 `os_registered=false` 和可读原因，并记录 error 级日志。可加 `/health` 或 capability probe 判断 blade-os 是否支持服务鉴权，而不是用 401 推断版本。

## 问题 7：服务鉴权依赖若“回退 user+CSRF”会与 Bearer 请求冲突

**严重程度：中**

**问题描述：** design §9 描述 `get_service_or_user` 先查 Bearer token，未命中则回退现有用户 + CSRF。当前 blade-agent 服务调用不会带浏览器 cookie 和 CSRF；如果 token 配错，blade-os 会回退到用户路径并返回 401/403。结合问题 6，blade-agent 很可能把“服务 token 错误”误判成未配置或不可达。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:176`-`docs/specs/260529-v2-app-publish/design.md:177`：blade-agent 服务调用只发送 Bearer token。
- `docs/specs/260529-v2-app-publish/design.md:229`：服务 token 未命中时回退 `get_current_user` + `require_csrf`。
- `/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:141`-`/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:146`：install 当前需要用户与 CSRF。

**建议：** 对带 Authorization Bearer 但 token 不匹配的请求，应明确返回 401/403 服务鉴权失败，不要回退浏览器用户鉴权。这样配置错误不会被混淆为未登录浏览器请求。

## 问题 8：`os_app_id` sanitize 未定义，存在冲突和长度边界风险

**严重程度：中**

**问题描述：** 当前 session_id 由 `MMDD-HHMM-xxxx` 生成，形如 `0529-1830-ab12`，拼接 `blade-app-` 后满足 Blade OS 正则且长度远小于 64。但 design 只写 `sanitize(session_id)`，没有定义算法。若未来或导入历史 session 使用 UUID、下划线、冒号、大写、超长字符串，简单替换/截断会造成两个不同 session 映射到同一个 `os_app_id`，或者超过 blade-os 的 64 字符上限。

**证据：**
- `host/src/blade_agent/host/_engine_helpers.py:341`-`host/src/blade_agent/host/_engine_helpers.py:345`：当前新 session_id 为 `MMDD-HHMM-` 加 4 个随机字符。
- `host/src/blade_agent/host/_engine_session_create.py:72`：新会话使用 `short_session_id()`。
- `/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:46`-`/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:68`：app id 正则为 `^[a-z][a-z0-9-]{1,63}$`。
- `docs/specs/260529-v2-app-publish/design.md:161`：只写 `sanitize(session_id)`，未给出冲突处理。

**建议：** 明确定义 `os_app_id` 生成规则，例如 `blade-app-` + normalized prefix + 短哈希，并保证总长 <= 64。对当前短 session 可保持可读，但必须把 hash 纳入唯一性，避免历史/异常 id 冲突。

## 问题 9：下线时先删容器会丢失 `os_app_id`

**严重程度：中**

**问题描述：** design 规定 `os_app_id` 只存在 Docker label 中，又把 unpublish 顺序写成校验归属 → `DeployManager.undeploy` → `BladeOsClient.delete(os_app_id)`。如果容器先被删除，后续就无法从 label 读取 `os_app_id`，只能重新计算；但重新计算依赖 sanitize 规则稳定且无冲突，且无法处理“推送失败时 label 置空/推送成功后 label 未更新”等状态差异。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:113`：`os_app_id` 存在部署容器 label。
- `docs/specs/260529-v2-app-publish/design.md:145`：`undeploy()` 删除部署容器。
- `docs/specs/260529-v2-app-publish/design.md:165`：unpublish 顺序是先 undeploy，再 delete Blade OS 图标。

**建议：** 下线前先读取部署记录和 `os_app_id`，再删容器和图标。若需要容忍容器已丢失，应以确定性 `os_app_id` 生成规则兜底，但不能依赖被删除容器的 label。

## 问题 10：对账 `registered - alive` 在图标先注册、容器后创建/标记时会误删

**严重程度：中**

**问题描述：** 对账以存活部署容器的 `os_app_id` 为唯一基准，管理页 GET 还会顺带触发。若发布流程在容器创建、label reload、install 图标、返回之间与对账并发，或者实现时为了用户感知先注册图标后启动容器，对账可能看到 `registered` 中有新图标但 `alive` 尚未包含，从而删除刚上线图标。另一个失败路径是 install 成功但容器创建失败：对账会删图标，但用户收到的错误/补偿策略没有定义。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:196`-`docs/specs/260529-v2-app-publish/design.md:207`：对账直接删除 `registered - alive`，且 GET 列表时触发。
- `docs/specs/260529-v2-app-publish/design.md:201`：`alive` 来自存活部署容器 `os_app_id`。
- `host/src/blade_agent/host/sandbox/docker.py:692`-`host/src/blade_agent/host/sandbox/docker.py:715`：现有 Docker 创建后还会 reload，失败时主动移除，说明“容器创建中/创建后不可见/被移除”的窗口真实存在。

**建议：** 对账删除应有宽限期或二次确认；发布流程应定义状态顺序，确保容器成功且 label 可见后再 install 图标。若 GET 列表触发对账，应异步且加锁，避免与正在发布的同一 app 并发。

## 问题 11：`list_all_os_app_ids()` “存活容器”语义与 `restart: unless-stopped` 不清晰

**严重程度：中**

**问题描述：** design 一方面要求 `restart: unless-stopped` 保证宿主重启后应用恢复，另一方面对账使用“存活部署容器”的 `os_app_id` 作为基准。如果实现只列 running 容器，宿主重启、Docker daemon 恢复、应用 crash/restarting 期间可能把仍应存在的图标删掉；如果列 all 容器，又会保留已退出但实际不可访问的应用图标。设计没有定义 `created/running/restarting/exited` 哪些状态应展示、哪些状态应参与对账。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:126`：部署容器使用 `restart: unless-stopped`。
- `docs/specs/260529-v2-app-publish/design.md:148`：`list_all_os_app_ids()` 列出“存活部署容器”的 `os_app_id`。
- `docs/specs/260529-v2-app-publish/design.md:201`：对账基准为 `alive`。
- `docs/specs/260529-v2-app-publish/design.md:220`：管理页要展示运行状态，但未定义状态到用户文案的映射。

**建议：** 明确容器状态模型：列表可展示 running/restarting/exited，访问链接只对可访问状态强调；对账应以“存在且未被用户下线”的容器为基准，而不是模糊的 alive。纯 label 方案下可用容器存在性 + status label/状态判断，但要避免重启窗口误删。

## 问题 12：环境注入假设基本成立，但设计漏掉 runtime_env 覆盖风险

**严重程度：低**

**问题描述：** `_make_env_resolver` 闭包确实能拿到 `session_id`，Bash 工具会把 resolver 返回的环境透传到 sandbox exec；新增 `BLADE_SESSION_ID` 不会天然破坏 `BLADE_API_URL`/`BLADE_API_TOKEN`。但当前合并顺序是 Blade CLI 注入后再合并 `runtime_store`，用户/前端传入的 runtime_env 可以覆盖 `BLADE_API_URL`、`BLADE_API_TOKEN`，未来新增的 `BLADE_SESSION_ID` 也可能被覆盖，导致 CLI 发布到错误 session 或错误后端。

**证据：**
- `server/src/blade_agent/server/deps.py:75`-`server/src/blade_agent/server/deps.py:86`：resolver 接收 `session_id`，先合并 `compose_blade_cli_env(user_id)`，最后合并 `runtime_store.get(session_id)`。
- `server/src/blade_agent/server/deps.py:224`-`server/src/blade_agent/server/deps.py:257`：`compose_blade_cli_env` 注入 `BLADE_API_URL`/`BLADE_API_TOKEN`。
- `host/src/blade_agent/host/tool_host/bash.py:184`-`host/src/blade_agent/host/tool_host/bash.py:200`：Bash 工具把 resolver 环境合并后传给 command runner。
- `host/src/blade_agent/host/sandbox/docker.py:881`-`host/src/blade_agent/host/sandbox/docker.py:893`：Docker exec 使用传入的 `environment`。

**建议：** 在 resolver 中把 `BLADE_SESSION_ID` 和 Blade CLI 鉴权变量放在最终覆盖层，或显式禁止 runtime_env 覆盖 `BLADE_*` 内部变量。至少要在设计中说明覆盖优先级。

## 问题 13：部署容器不一定能继承 sandbox 的非 root 与 HOME 行为

**严重程度：中**

**问题描述：** design 说沿用 sandbox 镜像的非 root 用户策略，但现有 Docker sandbox 实际通过 `DockerSandboxProvider` 在容器创建时显式设置 user、HOME 目录、labels、extra_hosts、资源限制等。新增 `DeployManager` 若直接 docker-py 创建容器，需要复用这些私有/半私有逻辑，否则部署容器和开发沙盒的用户、HOME、缓存路径、权限可能不一致，导致同工作区启动命令在开发态可跑、部署态失败。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:96`：设计仅笼统说复用 docker client、镜像配置与 label 工具。
- `docs/specs/260529-v2-app-publish/design.md:249`：安全考虑称沿用 sandbox 镜像的非 root 用户策略。
- `host/src/blade_agent/host/sandbox/docker.py:661`-`host/src/blade_agent/host/sandbox/docker.py:684`：sandbox 创建容器时显式设置 environment、user、labels、extra_hosts、资源限制。
- `host/src/blade_agent/host/sandbox/docker.py:89`-`host/src/blade_agent/host/sandbox/docker.py:96`：sandbox 通过 HOME 指向 `/workspace/.home` 改变依赖安装和缓存落点。

**建议：** 抽出可复用的 sandbox container spec builder，或在设计中逐项列出 DeployManager 必须保持一致的参数（user、HOME、env、extra_hosts、working_dir、资源限制、labels）。不要只复用镜像名。

## 问题 14：Blade OS registry 读取当前也需要用户 cookie

**严重程度：中**

**问题描述：** design 的 `BladeOsClient.list_blade_app_ids()` 计划调用 `GET /api/v1/apps/registry` 做后台对账，但当前 registry 路由同样依赖 `get_current_user`。§9 只计划改 install/delete 鉴权，没有说明 registry 如何允许服务身份访问。这样对账任务在无浏览器 cookie 的 server 后台会拿 401，无法执行。

**证据：**
- `docs/specs/260529-v2-app-publish/design.md:178`：对账客户端调用 `GET {BASE}/api/v1/apps/registry`。
- `docs/specs/260529-v2-app-publish/design.md:229`-`docs/specs/260529-v2-app-publish/design.md:230`：blade-os 改动只提 install/delete。
- `/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:96`-`/Users/yangliu35/code-space/blade-os/backend/app/api/v1/apps.py:100`：registry 当前依赖 `_RequireUser`，即 `get_current_user`。

**建议：** blade-os 服务鉴权改造必须覆盖 registry，或新增专用服务端 registry/list endpoint。否则对账功能设计不可实现。

## 问题 15：V1 与 V2 容器名/对账隔离基本可行，但端口隔离不可行

**严重程度：中**

**问题描述：** V1 deploy 容器名默认为 `deploy-{session_id}`，V2 容器名为 `blade-deploy-...` 且带 `blade.deploy=true`，因此按 label 对账不会误删 V1 容器或 V1 图标。但端口层没有隔离，见问题 1；另外同一 session 若既存在 V1 deploy 又存在 V2 deploy，用户会看到两个不同入口，设计没有说明迁移或提示。

**证据：**
- `server/src/blade_agent/services/vibe_coding.py:410`-`server/src/blade_agent/services/vibe_coding.py:419`：V1 deploy service 默认名为 `deploy-{session_id}`。
- `docs/specs/260529-v2-app-publish/design.md:104`：V2 用 `blade.deploy=true` 识别部署容器。
- `docs/specs/260529-v2-app-publish/design.md:120`：V2 容器名为 `blade-deploy-<sanitized_session>-<short_uuid>`。

**建议：** 继续保持 label 隔离用于 V2 对账，但端口池必须隔离或统一。管理页应明确只展示 V2 发布应用，避免用户误以为 V1 发布也会出现。

## 总体结论

**暂不建议进入实现。** 当前设计的主链路方向可行，环境注入假设也基本成立，但以下高优先级问题必须先修正设计后再实现：

1. 端口分配不能使用 `23001..25000` 且不能只以 V2 label 为端口真相源。
2. 重发替换流程必须先保留旧端口并定义失败回滚，不能先删容器再尝试复用。
3. 快照不能默认使用硬链接 `cp -al`，否则线上写入会污染开发态 workspace。
4. Blade OS 集成必须区分未配置、未升级、鉴权失败，并把 registry 服务鉴权纳入设计。
5. `os_app_id` sanitize、对账时序、容器状态模型需要明确，否则会出现误删图标或 id 冲突。

这些问题解决后，再进入实现会更稳妥。
