# 技术方案审查结论 V2

## 阻塞问题

### 1. 固定 24px SVG 区域与无限分支列模型冲突

- 位置：`docs/specs/260326-checkpoint-redesign/design-v2.md:33-38`、`docs/specs/260326-checkpoint-redesign/design-v2.md:57-65`
- 问题：方案把左侧绘图区域固定为 24px，同时列分配算法允许 `column=1,2...` 持续递增，但没有定义列间距、最大列数、文本缩进策略或横向溢出策略。
- 风险：当同一父节点存在多个分支，或分支继续分叉时，线段和圆点会直接压到文本区域，导致图形不可读；当前抽屉版依赖拖拽/缩放处理宽图，V2 删除这些能力后会在真实多分支会话中退化。
- 建议：补充明确的宽度模型，例如 `leftGutter = base + columnCount * gap`，并定义超限时的横向滚动、分支折叠或列压缩规则。

### 2. 方案删除了现有的孤儿节点/环检测保护，但没有给出等价兜底

- 位置：`docs/specs/260326-checkpoint-redesign/design-v2.md:81-82`
- 现状：`web/apps/web/src/components/session/HistoryDrawer.tsx:312-400` 当前实现会把缺失父节点的 checkpoint 提升为根节点，并在检测到环时输出占位节点，避免整棵树丢失或递归失控。
- 问题：V2 明确写成“简化为 `buildLayoutNodes`”，但没有说明这些保护逻辑如何保留。
- 风险：日志损坏、旧数据异常、未来后端排序调整、或 compaction/rewind 交错造成的非理想树结构，都可能让内联图直接漏节点、卡死或渲染异常；这与 `requirements-v2.md:5` 中“保持已有的后端逻辑和交互流程不变”相冲突。
- 建议：把“孤儿节点提升”“缺失节点占位”“环检测短路”写成 `buildLayoutNodes` 的显式约束，而不是作为可删实现细节。

### 3. DFS 布局未定义稳定排序规则，图会在刷新后重排

- 位置：`docs/specs/260326-checkpoint-redesign/design-v2.md:57-61`
- 问题：方案只写了“DFS 遍历树，主分支 column=0，其他分支递增”，但没有定义 sibling 的稳定顺序，也没有规定活跃子链必须优先布局。
- 风险：同一批 checkpoint 在不同刷新时机下可能得到不同的行序，导致当前叶子节点位置跳动；内联图没有抽屉视图的独立空间和缩放能力，这种重排会明显降低可读性，也会让用户误判“当前路径”。
- 建议：补充确定性的排序规则，例如“活跃子链优先，其余兄弟按 `timestamp` 升序，再按 `id` 兜底”，并要求 `row` 只依赖输入数据而不依赖运行时遍历副作用。

## 主要风险

### 4. streaming 期间已打开确认弹窗的状态切换没有定义，可能绕过禁用交互约束

- 位置：`docs/specs/260326-checkpoint-redesign/requirements-v2.md:39-42`、`docs/specs/260326-checkpoint-redesign/design-v2.md:83-85`
- 现状：当前实现的禁用判断主要发生在节点点击入口，确认按钮本身是否在 `disabled` 切换后同步锁死，需要单独处理，见 `web/apps/web/src/components/session/HistoryDrawer.tsx:90-127`、`web/apps/web/src/components/session/HistoryDrawer.tsx:300-303`。
- 问题：V2 只写了“streaming 时禁用所有节点点击”，没有定义“如果用户已经点开 AlertDialog，然后 streaming 开始”时该怎么处理。
- 风险：用户可能在流式响应进行中仍然确认 rewind，造成会话状态竞态。
- 建议：明确要求 streaming 开始时关闭待确认弹窗，或至少让确认按钮与说明文案同步进入禁用态。

### 5. rewind 后的刷新链路没有被设计化，REST 历史与 Socket 流式通道的一致性验证缺失

- 位置：`docs/specs/260326-checkpoint-redesign/design-v2.md:84`
- 现状：当前前端除了 `rewindSession + setRewindDraft + fallback refresh` 外，还依赖 `session:rewind` Socket 事件来清空 mode、重载消息并失效 checkpoints，见 `web/packages/core/src/api/socket.ts:309-325`。
- 问题：V2 没有把这条事件链写进设计，也没有定义缺失 Socket 事件时的最低保证，更没有列出需要同时验证“历史加载”和“流式回放”两条通道。
- 风险：实现者若只保留本地 `fallback refresh`，会丢掉 mode 清理或 query 失效的一部分副作用；同一个 rewind 操作在“实时使用”和“刷新后重新进入页面”两种路径下可能出现不一致。
- 建议：在设计文档里补充完整链路：`POST /rewind -> session:rewind -> 清理 mode -> setActiveSession -> invalidate checkpoints -> ChatInput 消费 rewindDraft`，并列出对应的前端集成测试场景。

### 6. 文档缺少测试策略，无法覆盖本次改动最容易回归的交互边界

- 位置：`docs/specs/260326-checkpoint-redesign/design-v2.md`
- 问题：本设计没有单独的“测试策略”章节，也没有列出最关键的 UI 回归用例。
- 风险：以下行为都很容易在重写 `SessionDetail` 时被破坏，却没有被方案要求覆盖：
  - 多根节点/孤儿节点/循环引用的渲染结果
  - 活跃链节点直接回退 vs 非活跃节点确认回退
  - streaming 中禁用、streaming 途中弹窗打开、rewind 失败
  - `session:rewind` 推送路径与刷新后历史加载路径的一致性
- 建议：补充最少一组纯函数布局测试和一组组件交互测试，否则本次“删除旧组件 + 重写入口组件”的回归风险过高。
