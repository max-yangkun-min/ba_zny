# 需求文档：LLM 请求观测增强

## 简介

为 Blade Agent 的 LLM 请求链路增加两项观测能力：
1. **OpenRouter 应用标识**：在请求头中携带应用名称和版本信息，使请求在 OpenRouter 控制台中可追溯
2. **缓存命中率观测**：采集 LLM Provider 返回的 prompt cache 信息，提供按时间、用户、调用来源（UI / SDK）维度的统计和可视化

## 需求

### 需求 1 - OpenRouter 应用标识 Header

**用户故事：** 作为运维/开发者，我想在 OpenRouter 控制台上看到每条请求来自 Blade Agent 的哪个版本/哪台机器，以便排查问题和统计用量

OpenRouter 支持 `X-Title` Header 用于应用标识，显示在 OpenRouter 控制台的请求列表中。

#### 验收标准

1. **已发布版本**：当 Blade Agent 以正式发布版本运行时，`X-Title` 的值应为 `Blade Agent v{version}`（例如 `Blade Agent v0.2.1`），版本号从 pyproject.toml 读取
2. **Dev 模式**：当 Blade Agent 以开发模式运行时，`X-Title` 的值应为 `Blade Agent dev ({username}@{hostname})`（例如 `Blade Agent dev (yangliu@MacBook-Pro)`），让人一眼看出是谁的开发环境
3. 判定逻辑：如果环境变量 `BLADE_ENV` 为 `production` 则为发布版本，否则一律视为 dev 模式
4. 该 Header 对所有 LLM Provider 都发送（OpenRouter 会使用，其他 Provider 会忽略，无害）
5. Header 注入失败（如获取 hostname 异常）不得影响 LLM 请求的正常发送

### 需求 2 - 缓存命中率采集与存储

**用户故事：** 作为运维/开发者，我想看到各会话、各请求的 prompt cache 命中情况，以便评估缓存效果、优化成本

OpenAI Chat Completion API 兼容格式（OpenRouter、vLLM 均适用）返回 cache 信息的字段为：
- `usage.prompt_tokens_details.cached_tokens`

#### 验收标准

1. 当 LLM 响应中包含缓存相关字段时，系统应将以下信息记入 payload log：
   - `prompt_tokens`：总输入 token 数
   - `completion_tokens`：总输出 token 数
   - `cached_tokens`：缓存命中 token 数（从 `prompt_tokens_details.cached_tokens` 提取）
2. 当 LLM 响应中不包含缓存字段时，`cached_tokens` 记为 `null`（而非 0），以区分"无缓存"和"缓存为零"
3. 解析 usage 字段时，如果响应结构异常（字段缺失、类型错误），应 fallback 为 null 并记日志，不得抛异常

### 需求 3 - 缓存统计 REST API

**用户故事：** 作为运维/开发者，我想通过 API 查询缓存统计数据，以便在前端展示或接入外部监控

#### 验收标准

1. 系统应提供 `GET /api/stats/cache` 接口，返回指定时间范围内的缓存统计
2. 支持以下查询参数：
   - `start`、`end`：时间范围（ISO 8601 格式），默认最近 24 小时
   - `interval`：聚合粒度（`5m` / `1h` / `1d`），默认 `1h`
   - `source`：调用来源过滤（`ui` / `sdk` / `all`），默认 `all`
3. 返回内容应包含：
   - 时间序列数据：每个时间桶内的 `total_requests`、`total_prompt_tokens`、`total_completion_tokens`、`total_cached_tokens`、`cache_hit_rate`（百分比）
   - 汇总数据：整个时间范围的总计
4. 接口调用失败不影响其他 API 的正常工作

### 需求 4 - 前端缓存统计面板

**用户故事：** 作为运维/开发者，我想在 Web 界面上看到缓存命中率的折线图和统计概览，以便快速判断系统运行状态

#### 验收标准

1. 在 Studio 管理页面中新增「LLM 观测」标签页
2. 页面顶部显示概览卡片：总请求数、总 token 消耗、平均缓存命中率
3. 页面主体显示折线图：X 轴为时间，Y 轴为缓存命中率（%），可切换时间粒度（5分钟 / 1小时 / 1天）
4. 支持按来源（UI / SDK）筛选或对比显示
5. 图表加载失败时显示友好的错误提示，不影响页面其他功能

### 需求 5 - 兼容多种 Inference API

**用户故事：** 作为运维/开发者，我希望观测功能在所有已接入的 LLM Provider 上都能正常工作

#### 验收标准

1. 应用标识 Header（`X-Title`）对所有 Provider 都发送
2. 缓存信息采集兼容 OpenAI Chat Completion API 格式（OpenRouter 和 vLLM 均使用此格式）
3. 当 Provider 不返回 cache 相关字段时，系统正常运行，统计数据中该 Provider 的缓存命中率显示为"N/A"
