# 沙盒端口机制重构 — 讨论纪要

> 本文件是**讨论 / 调研阶段**的成果记录，不是最终设计文档。
> 目的：把目前讨论中**已确定**、**已否决**、**已查证**、**待确认**的结论统一记录下来，方便后续查阅与撰写 `requirements.md` / `design.md`。
> 记录日期：2026-06-24（含后续修订）

---

## 一、背景与动机

### 1.1 现状机制（已调研确认）

系统里其实有**两套互相独立**的端口机制：

| | 沙盒调试端口 | 发布应用端口 |
|--|--|--|
| 宿主端口范围 | 30000–30499（共 500 个） | 25001–27000 |
| 容器内端口 | 固定 5000–5004 | 应用自定义（manifest.port） |
| 分配粒度 | 每会话 5 个连续端口 | 每应用 1 个 |
| 触发条件 | 仅 `solution_id == "vibe-coding-v2"` | `blade deploy` |
| 管理者 | `SandboxPortPool`（SQLite） | `DeployManager`（独立池） |
| 网络模式 | bridge + 端口映射 | bridge + 端口映射 |
| 生命周期 | 临时，随会话回收 | 持久，长期运行 |
| 注入方式 | `PortMapping(container_port, host_port, access_url)` 写进提示词 | Blade OS 注册 external_url |

- 端口映射方式是**内外异号**：容器内 5000 → 宿主 30020 之类。
- 智能体通过提示词被告知"容器内 5000–5004 对应外部哪些端口"，需要自己做内外翻译。

### 1.2 核心痛点

1. **机制复杂**：内外两套端口号 + 分配状态（SQLite）+ 会话级快照（json）+ 会话状态 + 容器状态，多方一致性难维护。
2. **回收 / 重启后错乱**：沙盒回收、后端重启后，分配状态和现实对不齐，导致沙盒起不来或端口不一致。
3. **最痛的业务问题（驱动本次重构）**：智能体说"应用启动在 30020"，用户访问 30020 却不通。**用户是财务/法务/市场等非技术人员，这种困扰极大。**
4. **🔴 端口段踩中系统服务（盒子环境致命）**：现状沙盒池 30000–30499 直接压在 box-deploy 既定的系统服务段上（见第五节）。例如 30020 在盒子上是 nexus（pip/npm 换源入口），沙盒一旦分到该端口即与系统服务冲突——这是盒子上"沙盒偶发起不来"的真正元凶之一。

### 1.3 「30020 访问不通」的四个根因（均源自"内外异号"这个间接层）

1. **智能体翻译错**（最常见）：被告知"内部 5000 = 外部 30020"，它要做心智转换，结果直接 `http.server 30020`，容器内监听 30020 而 30020 没被映射出去 → 不通。
2. **应用绑了 `127.0.0.1` 而非 `0.0.0.0`**：docker 转发进来的流量到不了。
3. **时序错位**：智能体说"好了"，但服务还没起来 / 已崩。
4. **状态漂移**：重启 / 回收后映射失效或换给别的容器。

> 关键认知：第 1、3、4 条都来自"内外两套端口号 + 让人/智能体对账"。**只要还存在间接层，这些坑就堵不完。**

---

## 二、已确定的方案方向（已采纳）

以下为讨论中逐步确认、用户已拍板的方向。编号供后续 `design.md` 引用。

### D-01 同号映射（核心）
容器内监听端口 **==** 宿主映射端口（如 `21345 → 21345`）。bridge 模式下用 `docker run -p 21345:21345` 实现（容器内端口本来就能设成跟宿主一样）。
- **价值**：彻底消除"内外两套端口号"的间接层。智能体看到的、监听的、说出口的端口号，和用户访问的端口号**是同一个数字**，从根上消灭"鸡同鸭讲"。
- **关键认知**：拿到了 host 网络"内外一致"的全部好处，却不引入它的任何坏处（见 D-否1）。

### D-02 端口绑「会话」，不绑「容器」
端口作为会话不可变属性持久化。
- 容器可被回收（省资源），但**端口为该会话预留，不随容器死亡释放**。
- **必须改现状**：当前 orphan reaper 是 `reap_sandbox_orphans(on_reap=port_pool.release)`，杀容器即释放端口。新方案下要**解耦**——回收容器但保留端口。
- **价值**：会话存活期间端口恒定，容器重建拿回同一端口，智能体说的端口始终有效，回收/重启对用户透明。

### D-03 端口回收规则（已细化）
端口仅在以下情况释放：
1. 会话被**真正删除** → 立即 `release` 端口。
2. 端口池**接近耗尽**时触发回收：
   - **跳过已收藏（置顶）的会话**——系统中即 `is_pinned`（`index.py` 已有该字段；`find_stale_unpinned` 是可参照的现成模式）。
   - 在**未置顶**的会话中，**按会话轮数最短优先回收**（轮数越少代表越"轻"，回收代价最小）。
- ✅ 实现已确认：「会话轮数」用 sessions 表已有的 **`last_sequence`** 字段（每轮自增，`index.py:761-788` 有 `next_sequence`/`current_sequence`），回收排序 `ORDER BY last_sequence ASC`。需补 `SessionInfo`（`_index_models.py`）与 `_index_serialization.py` 的字段映射（当前 ORM 层未映射该字段）。

### D-04 端口段：沙盒调试池 → 21000–25000（用户拍板）
**沙盒调试端口池从 30000–30499 搬到软件工厂段 21000–25000**（box-deploy `docs/资源规划.md` 的"软件工厂测试服务 21000–23000 + 测试部署 23001–25000"整段）：
- 容量 **4000 个端口**，每会话 3 个 ≈ **1333 并发会话**。
- < 32768（避开 Linux ephemeral range）、避开 30000s 系统服务段、整数段。
- **🔴 硬依赖（关联 issue #980）**：21000–25000 当前被 active 的旧 `vibe_coding` 模块占用（测试 21000–23000 + 发布 23001–25000）。沙盒池要吃下整段，**前提是旧 `vibe_coding` 退役、端口腾出**——否则两个分配器同分一段会运行时冲突。因此本项目落地**依赖 #980（统一两套发布、旧 vibe_coding 退役）先行或并行**。

> ⚠️ 修订历史：早期建议 27001–32767（撞 30000s 系统服务，废弃）→ 再改 21000–23000（撞 vibe_coding 测试端口）→ 最终用户拍板用整段 21000–25000，配合 vibe_coding 退役（#980）。

### D-05 每会话端口数 5 → 3

### D-06 所有会话统一分配端口
不再限 `vibe-coding-v2`；临时/持久、软件工厂/普通会话一律分配端口。（与 D-04 配套）

### D-07 提示词端口注入：每个端口只给单一端口号（已修订措辞）
每会话注入 **3 个端口**（D-05），但每个端口**只注入它自己那一个号**（同号），让智能体直接 `监听 0.0.0.0:<port>`。
- 对比现状：现状给"内外两个号"让智能体翻译；新方案取消翻译，一个端口一个号。

### D-08 端口变化时插入一次性提示（已明确）
当端口在会话期间变化（如 LRU 回收后重新分配），向智能体注入提示："端口号从 X 变成了 Y"。
- **产品决策（用户已明确）**：**只作为一次性 system reminder 注入，不持久化、不每轮重复**。即仅在变化发生后的那一次对话中出现一次。
- ✅ 实现已确认：用 core 的 **`LlmRequestHook.prepare_llm_request()`**（`core/hooks.py:118-138`，`runtime/loop.py:574-585` 调用）。它在发给 LLM 前修改 messages 且**不写入 `JsonlHistoryStore`**（已有 `CompressLlmRequestHook` 同模式为证），用 session/turn 集合保证只注入一次。新增一个 hook 在 `chat.py` 注册即可，不改现有持久化路径。
  - 设计细节（留 design.md）：「旧端口」来源——端口在 LRU 回收重分配的那一刻，后端把"X→Y 的变化"记一笔待通知标记，hook 读到后注入一次并清除。

### D-09 就绪探测
后端探测端口实际可达后，才向用户呈现"打开应用"；未就绪时显示"应用正在启动…"。
- **价值**：兜住根因 2（绑 127.0.0.1）和根因 3（时序），消灭死链接。

### D-10 用户只见「打开应用」按钮，不见端口号
前端根据端口映射（权威数据源）渲染按钮，用户点击即进入，从不接触端口号。
- **价值**：给非技术用户端口号本身就是设计失误；端口号不该出现在用户面前。

### D-11（降级，非关键决策）应用内部不要硬编码调试端口
**用户质疑其必要性，已降级**：发布是独立容器独立端口的快照，应用内部用相对路径本是通用常识，并非本次端口重构特有；靠提示词约束效力有限。
- 处理：**不作为关键决策**，最多在开发应用的提示词里留一句"前后端通信用相对路径，别写死端口"。可直接删除。

---

## 三、已否决的方案（及理由）

### D-否1 Docker Host 网络模式 —— 否决
最初设想用 host 网络让内外端口一致，但有三个硬伤：
1. **安全隔离崩塌（决定性）**：沙盒跑不可信代码，host 网络下容器可直接 `localhost:8020` 打后端 API、连主机数据库、访问其它会话的服务。沙盒失去意义。
2. **不消除端口分配，只是转移复杂度**：host 网络下容器不能都用 5000，端口池逻辑反而必须保留，还要动态告诉智能体监听哪个端口。
3. **macOS 开发环境基本不可用**：Docker Desktop 的 host 网络是 4.34+ 的 beta，限制多，开发/生产行为分叉。

> 同号映射（D-01）拿到了 host 网络"内外一致"的好处，规避了以上全部坏处。

### D-否2 检测 `userland-proxy` 配置再做不同应对 —— 否决
讨论中提出"读取 docker 配置看 userland-proxy 是否开启，按结果分支处理"。否决理由：
1. **不可靠**：取值有三个来源（daemon.json / 命令行参数 / 内置默认），读配置文件看不全命令行覆盖；远程 dockerd、权限等进一步增加不确定性；`docker info` 也不直接暴露该字段。
2. **不必要（主因）**：主方案"端口段避开 ephemeral range + 避开系统服务段"对 `userland-proxy=true/false` **同时都是最优解**，根本没有需要分支的地方。
3. **违背初衷**：本次重构就是要砍复杂度，"运行时探测配置 + 双代码路径"是往回加复杂度和故障点。

> 工程原则：不要靠"检测环境再改变行为"，要选一个**对所有环境都成立**的单一健壮方案。
> **建设性替代**：把"读环境"降级为**诊断自检**——启动时把 `ip_local_port_range`、docker 版本、端口池容量等打进日志/告警，仅用于可观测性，不用于切换行为。

### D-否3 域名 / 子域名路由 —— 不采用
产品要做成盒子卖，不想搞域名/DNS/证书。
- 澄清：发布应用**本来就不需要域名**，用 IP:端口即可（现状）。
- 中途用 `https://host/s/{session_id}/` 举例时带入了 host/子域名，造成误解，已撤回——与方案无关。

### D-否4 单端口 + 路径路由 —— 暂不采用
`http://盒子IP:端口/apps/{id}/` 形式可彻底删掉端口池，但：
- 应用必须兼容子路径（相对 base href，否则 SPA 资源路径裂）。
- 与"用端口、不用域名"的诉求相比，工程成本更高。
- 仅在未来想"单端口收口"时再考虑。

### D-否5 同事方案"子网 + Nginx" —— 方向对，但需修正
- **本质就是反向代理**，方向正确。
- "沙盒间还会抢端口"这个担心**取决于一个设计选择**：
  - 若 Nginx 连**宿主映射端口** → 会抢（没意义）。
  - 若 Nginx 与沙盒在同一 docker 自定义网络、连**容器 IP:固定端口** → **不抢**（每个容器独立 IP/网络命名空间，都可用同一端口）。
- 真正难点不是抢端口，而是**动态服务发现**（沙盒频繁增删，upstream 怎么跟着变）。原生 Nginx 静态 upstream 不擅长，需 Traefik/Caddy（docker label 自动发现）或后端自写代理。
- **现状结论**：用户坚持"端口访问、不用域名/路径"，因此最终走 D-01 同号映射，而非反代。反代方案存档备查。

---

## 四、关键技术发现（已查证）

### 4.1 Linux 临时端口范围（ephemeral port range）冲突 —— 真实问题

- **默认范围 32768–60999**，由 `net.ipv4.ip_local_port_range` 控制（多来源确认）。
- 任何**出站连接**（apt/pip/git pull/docker pull、容器调外部 API、后端连 LLM/DB/DNS 等）都会临时占用该范围内一个**源端口**。
- **冲突机制**：若固定宿主端口落在此范围内，docker 要 bind/转发该端口时，可能**恰好**它正被某出站连接借作源端口 → bind 失败 / 连接跟踪冲突。
- **特征**：是**低概率竞态**，出站连接密集的机器上才明显；表现为"沙盒偶发启动失败，重试又好了"，极难复现定位。
- **权威背书**：公认运维最佳实践——"固定服务监听端口不应放在 ephemeral range 内"。
  - Veritas：*"a connecting application is allowed to bind any port in the ephemeral range, including an unused well-known service port"*。
  - 通用原则：*"keep service ports outside the ephemeral port range"*。
- **解法**：端口段放在 **< 32768**（D-04 的 21000–25000 段天然满足），零系统配置改动。

#### 诚实修正（讨论过程中我自我纠正的点）
- ❌ 一度打算引用的 echorand.me 文章**不支持**本论点（它讲出站源端口被 AWS NACL 限制，是另一回事），已撤回。
- ⚠️ moby issue #9293 的精确场景是 docker **动态**选端口撞上一个 **LISTEN 进程**，并非"固定端口被瞬时出站源端口抢占"，机制相关但非同一画面。
- ⚠️ 最初把它说得像"高频必现"，**校准为"低概率竞态、密集出站时才明显"**。
- ❌ 早期建议端口段 27001–32767 **错误**（会撞 box-deploy 30000s 系统服务段），已改为对齐 box-deploy 的 21000–25000。

### 4.2 docker `userland-proxy` 是什么

控制"宿主端口 → 容器端口"转发走哪条路：

| | userland-proxy=true | userland-proxy=false（纯 DNAT） |
|--|--|--|
| 实现 | 每发布端口起一个 `docker-proxy` 用户态进程，**真 bind+listen** 宿主端口 | iptables/nftables 在内核 PREROUTING 做 DNAT，**不 bind socket** |
| 可见性 | `ss -ltnp` 能看到 docker-proxy 监听 | 看不到监听者，只有转发规则 |
| 开销 | 每端口一进程（几 MB）+ 用户态拷贝 | 无进程、内核转发，性能更好 |
| 默认 | **true**（与 DNAT 叠加，DNAT 为主，proxy 兜底） | 需显式关闭 |
| 保留原因 | 兜底 DNAT 处理不好的场景：宿主访问 `localhost:发布端口`、hairpin NAT | — |
| 关闭原因 | 高密度发布端口时省内存 | — |

- 与端口冲突关系：true 下表现为直接 bind 失败；false 下表现为更隐蔽的连接跟踪冲突。
- **结论**：无论取值，"端口段避开 ephemeral range"都稳 → **不需要检测 userland-proxy**（见 D-否2）。

---

## 五、端口空间规划（依据 box-deploy `docs/资源规划.md`）

> ⚠️ **这是本次最重要的事实更新**：box-deploy 已有强制的端口段划分，blade-agent 必须对齐，不能自行其是。
> box-deploy 规划文档路径：`~/code-space/box-deploy/docs/资源规划.md` §1.1。

### 5.1 box-deploy 既定端口段（节选关键段）

| 端口段 | 用途 | 与本项目的关系 |
|--|--|--|
| 80 | agent-os 主入口 | — |
| 3000 | Grafana | — |
| 8000–8009 | agent-os | — |
| 8010–8019 | skill | — |
| 8020–8029 | blade-agent（后端 8020） | 本服务 |
| 8030–8039 | 用户手册 | — |
| 9000–9099 | 观测 | — |
| 10000–10999 | 线上业务服务 | — |
| 19000–19099 | Blade OAuth | — |
| **21000–23000** | **软件工厂测试服务端口** | **→ 沙盒调试端口池** |
| **23001–25000** | **软件工厂测试部署端口** | **→ 发布应用端口** |
| 30000 | LLM Gateway | 系统服务，**禁止占用** |
| 30001–30009 | LLM 推理后端 | 系统服务，**禁止占用** |
| 30010–30019 | Embedding/Rerank | 系统服务，**禁止占用** |
| 30020–30029 | nexus 包源/瓦片地图（30020=pip/npm 换源入口） | 系统服务，**禁止占用** |
| 30030–30039 | 终端用户 UI | 系统服务，**禁止占用** |
| 32768–60999 | （Linux ephemeral range） | **禁止占用** |

### 5.2 本项目最终端口划分（本次）

```
21000 – 25000   统一沙盒端口池（4000 个端口，每会话 3 个 ≈ 1333 并发会话）
25001 – 27000   发布应用端口（DeployManager 现状，本次不动）
```

> **修订**：不再区分"沙盒调试"和"vibe_coding 部署"两个子段。21000–25000 整段统一分配给所有对话沙盒，每个对话 3 个端口，与对话 ID 绑定。

### 5.3 现状对照与本次取舍

| | 现状 | 本次处理 | box-deploy 规划 |
|--|--|--|--|
| 沙盒端口（统一） | 30000–30499（压在 LLM/nexus/embedding/UI 系统服务上，**致命**） | **改为 21000–25000**，所有会话统一分配 | 21000–25000（软件工厂段）✓ 对齐 |
| 发布应用（DeployManager） | 25001–27000 | **不动**（见第七节决策） | 规划之外 → 记为技术债 |

---

## 六、迁移与兼容性（老系统升级）

### 6.1 担忧
升级 Blade Agent 后，老版本创建的临时沙盒容器（占着端口）会不会"没人管"，永久占端口甚至导致新建 session 抢不到端口？

### 6.2 调研结论：老容器能被现有机制接管，僵尸风险低

- **回收器按 label 识别，不靠容器名、不靠新版字段**：
  - orphan reaper：`client.containers.list(filters={"label": "blade.session_id"})`（`_docker_reaper.py:70-74`）。
  - reconcile：`list_alive_session_ids()` 同样按 `blade.session_id` label 扫描（`docker.py:915-939`）。
- **判活兜底是安全的**（关键，调研 agent 曾漏判）：
  - `read_last_active`（`docker_bg.py:332+`）读不到心跳文件、也没有 `blade.last_active` label 时，**最终 `return 0.0`（不是 None）**。
  - reaper 中 `last_active is None` 才 skip（`_docker_reaper.py:112-114`）；返回 `0.0` 则 `idle = now - 0 = 极大值 > 1800s` → **被正常回收**。
  - 唯一返回 None（被 skip）的情形是瞬时 `docker.errors.APIError`，下一轮重试。
- **bind 探测兜底**：即便某老容器占着端口而池子无记录，`_detect_unavailable_host_ports` 会在分配前探测跳过，新建 session **不会因此失败**，最坏只是端口被慢慢蚕食。

### 6.3 决策与注意点
1. **不做升级一次性迁移清理（用户已明确）**：依赖现有 reaper 自然回收（idle > 1800s）+ bind 探测兜底即可，不专门写迁移代码。
2. **回收器识别规则必须保持向后兼容**：继续按通用 `blade.session_id` / 基础 label 识别，**严禁**改成"依赖新版才有的标记"，否则老容器全成僵尸。
3. **新旧端口段并存无碍**：老容器在 30000–30499，新容器在 21000–23000，互不重叠；老容器 idle 后被回收，端口自然消失。
   - 附带好处：迁移到 21000–23000 后，新沙盒**不再与 30000s 系统服务冲突**，等于顺手修了 §1.2 第 4 条致命问题。

---

## 七、发布应用端口

- 发布应用与沙盒是**两条平行线**，沙盒端口怎么变都不影响已发布应用：
  1. 发布走 `snapshot_workspace` 快照 + `DeployManager` 启动**独立容器**，运行时不依赖沙盒容器。
  2. 端口段独立、端口池独立、生命周期独立（持久长跑、重用上次端口）。
- **决策：本次不动发布段，保持 25001–27000。** 依据调研：
  1. **不存在紧迫性**：box-deploy **没有任何防火墙/反代强制端口段**（容器走 host 网络 + 端口映射直接暴露，`roles/agent/templates/blade-agent/docker-compose.yaml.j2:15` 为 `network_mode: host`，子容器 bridge 映射），现状 25001–27000 对外可正常访问。
  2. **目标段已被占用**：规划的 23001–25000 已被 `vibe_coding/store.py:40-41` 占用，DeployManager 迁过去会冲突。
  3. **迁移成本**：老发布容器在 25xxx，改段后 `_existing_host_port` 无法重用旧端口，已部署应用会被迫重新部署；`test_deploy_manager.py` 有 10+ 处硬编码 25001。
  4. 牵扯 vibe_coding 去留（CLAUDE.md 载明 SessionTemplate/vibe_coding 已废弃），属于独立问题，混入本次会放大范围与风险。
- **技术债（单独立项）**：发布段不符 box-deploy 规划。处理前提是先理清 vibe_coding 与 DeployManager 的关系（谁留谁走），再决定发布段归属。建议 `gh issue create` 记录。
- **唯一隐患**：应用代码内部硬编码了沙盒调试期端口 → 发布后失效（见 D-11，已降级为开发提示）。

---

## 八、决策汇总与剩余待办

### 8.1 已定决策（本轮调研后拍板）
| 事项 | 决策 | 依据 |
|--|--|--|
| 沙盒端口段 | 30000–30499 → **21000–23000** | 对齐 box-deploy 规划，避开系统服务段与 ephemeral range |
| 发布段 | **不动**（保持 25001–27000） | 无强制 + 23001–25000 已被 vibe_coding 占 + 迁移成本（第七节） |
| sandbox-ports.json | **并入单一数据源**（路径 A：host 直接读 `sandbox_port_pool` 表，删 json + write） | 两表同库、host 已有 SQLite 访问、~20 行（附录 A） |
| D-08 注入点 | **`LlmRequestHook.prepare_llm_request()`** 注入一次性 reminder | 不写历史、可控一次性（附录 B） |
| D-03 轮数字段 | **`last_sequence`** + 补 ORM 映射 | sessions 表已有自增字段（D-03） |

### 8.2 剩余待办
1. **技术债 issue（发布段）**：发布段不符 box-deploy 规划；处理前提是先理清 vibe_coding 与 DeployManager 的关系。建议 `gh issue create` 记录，不在本次范围。
2. **design.md 待细化**：D-08 的「旧端口→新端口」变化标记如何记录与清除；路径 A 中 `read_sandbox_ports` 复用哪个 SQLite 连接（SessionIndex 的 `_conn` vs 新建）；端口段常量与 `SandboxPortPool` 容量参数的落点。

---

## 附录 A：sandbox-ports.json 与 SQLite 的关系（回答"为什么不存数据库"）

现状端口信息**存在两处**：

| 存储 | 位置 | 角色 | 代码 |
|--|--|--|--|
| **SQLite** | `.sessions.db` 的 `sandbox_port_pool` 表（server 层） | 全局分配账本（哪个 host_port 给哪个 session） | `services/sandbox_port_pool.py` |
| **JSON 快照** | `<session>/.blade/sandbox-ports.json`（host 层） | 单会话端口映射副本，供 host 读取 | `sessions/manager.py:275-296` |

- host 读 json 的三个用途：建容器端口绑定（`_engine_runtime.py:128`）、构建提示词端口上下文（`port_context.py`）、返回前端（`sessions_helpers.py`、`sessions.py:264`）。
- 为什么两份：SQLite 在 server（全局分配视角），json 给 host（host 架构上不直连 server 的池）。
- **关键发现**：`SandboxPortPool` 用的 `.sessions.db` 和 host 的 `SessionIndex` **是同一个文件**（均 `workspace/.sessions.db`；`deps.py:163` / `index.py:49-64`），host 已有 SQLite 连接基础设施。
- **决策（本次执行，路径 A）**：把 `read_sandbox_ports`（`manager.py:293-305`）从读 json 改为直接查 `sandbox_port_pool` 表；删除 `write_sandbox_ports`（`manager.py:278-291`）、`_sandbox_ports_path`（275-276）及 server 侧 json 写调用（`sessions.py`）——因为 `SandboxPortPool.allocate` 本就已写表。约 ~20 行、1 个核心文件、极低风险，达成真正单一数据源。fork/token-count 等调用点走同一 `read_sandbox_ports`，无需改动。
- 路径 B（端口分配整体下沉 host，350+ 行）已否决：与"砍复杂度"目标相悖，收益有限。

---

## 附录 B：已确认的关键代码位置

| 功能 | 文件 | 关键位置 |
|--|--|--|
| 沙盒端口池常量/分配/对账 | `server/src/blade_agent/services/sandbox_port_pool.py` | 16-19（常量）、104-169（allocate）、209-240（reconcile）、259-298（端口探测） |
| 会话创建时分配端口 | `server/src/blade_agent/server/routes/sessions.py` | 416-436（仅 vibe-coding-v2）、750-752（删除释放）、264（读端口） |
| 端口持久化读写（json） | `host/src/blade_agent/host/sessions/manager.py` | 275-296（_sandbox_ports_path / write / read） |
| Engine 注入端口绑定 | `host/src/blade_agent/host/_engine_runtime.py` | 128-159 |
| Docker 容器创建/端口映射 | `host/src/blade_agent/host/sandbox/docker_container_create.py` | 148（network_mode=bridge）、156-160（ports） |
| 端口绑定规范化 / 存活扫描 | `host/src/blade_agent/host/sandbox/docker.py` | 122-142（normalize）、915-939（list_alive_session_ids） |
| 提示词端口映射数据结构 | `host/src/blade_agent/host/solutions/prompt_renderer.py` | 19-62（PortMapping） |
| 端口上下文构建 | `host/src/blade_agent/host/orchestrator/port_context.py` | 19-34 |
| 提示词端口归一化 | `host/src/blade_agent/host/orchestrator/prompt.py` | 227、258、303 |
| orphan reaper | `host/src/blade_agent/host/sandbox/_docker_reaper.py` | 70-74（label 过滤）、104-167（回收逻辑）、112-114（None→skip） |
| 判活兜底 | `host/src/blade_agent/host/sandbox/docker_bg.py` | 332+（read_last_active，末尾 return 0.0） |
| 启动时回收+对账 | `server/src/blade_agent/server/app.py` | 209（周期 reaper）、341-356（启动 reap+reconcile） |
| 会话置顶（收藏）/陈旧清理 | `host/src/blade_agent/host/sessions/index.py` | 377-386（set_pinned）、577-580（find_stale_unpinned）、517（排序） |
| 发布端口池/部署 | `host/src/blade_agent/host/deploy/manager.py` | 30-31（现状 25001-27000）、175-389 |
| 发布服务 | `server/src/blade_agent/services/app_publish.py` | 297-490（publish/unpublish） |

---

## 附录 C：参考链接（ephemeral port 查证）

- [Veritas — Best practices for minimizing bind conflicts for service ports including ephemeral range](https://www.veritas.com/support/en_US/article.100040677)
- [Cloudflare — How to stop running out of ephemeral ports](https://blog.cloudflare.com/how-to-stop-running-out-of-ephemeral-ports-and-start-to-love-long-lived-connections/)
- [moby/moby#9293 — docker should not use ephemeral ports which are already in use](https://github.com/moby/moby/issues/9293)
- [moby/moby#43054 — Linux kernel ephemeral port range ignored in Docker 20+](https://github.com/moby/moby/issues/43054)
- [The Ephemeral Port Range — ncftpd docs](https://www.ncftp.com/ncftpd/doc/misc/ephemeral_ports.html)

---

## 附录 D：box-deploy 端口规划要点（来源 `~/code-space/box-deploy/docs/资源规划.md`）

- 规则：**新增服务必须按 §1.1 段划分选端口**，并在资源规划文档登记。
- 软件工厂相关段：`21000–23000`（测试服务）、`23001–25000`（测试部署），均为"对客/生产外部可见端点"。
- 30000s 段全部为系统服务（LLM/embedding/nexus/UI），**不可占用**。
- 30020 = nexus pip/npm 换源入口（即用户一直举例的"30020"，现状沙盒撞它）。
