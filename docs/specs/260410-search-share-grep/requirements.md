# 需求文档

## 简介

本次迭代包含三个独立功能：为 Agent 提供基于 Brave Search API 的网络搜索工具、Session 分享功能、以及文本搜索工具（Grep）的增强。

## 关键决策

- **D-01**: Brave Search 工具作为独立的 `SearchToolProvider` 实现，仅当环境变量 `BRAVE_SEARCH_API_KEY` 存在时注册
- **D-02**: 提供两个搜索工具——`WebSearch`（摘要+链接）和 `WebFetch`（通过 Brave Summarizer API 获取网页全文摘要）
- **D-03**: Session 分享采用最简模型：`shared` 布尔标志，开启后任何登录用户通过 session URL 即可只读查看，无需额外 token
- **D-04**: Grep 工具底层替换为 Python ripgrep 绑定库，提升性能和功能
- **D-05**: Grep 结果中显示搜索路径，默认忽略隐藏文件/目录（`.` 开头）

## 需求

### 需求 1 - Brave Search 网络搜索工具

**用户故事：** 作为 Agent 的使用者，我希望 Agent 能够搜索互联网获取最新信息，以便在对话中提供更准确、更及时的回答。

#### 验收标准

1. 当环境变量 `BRAVE_SEARCH_API_KEY` 已配置时，Agent 的工具列表中应出现 `WebSearch` 和 `WebFetch` 两个工具
2. 当环境变量 `BRAVE_SEARCH_API_KEY` 未配置时，这两个工具不应出现在工具列表中
3. 当 Agent 调用 `WebSearch` 工具时，系统应调用 Brave Web Search API (`/res/v1/web/search`)，返回搜索结果的标题、摘要和 URL
4. 当 Agent 调用 `WebFetch` 工具时，系统应调用 Brave Summarizer API (`/res/v1/summarizer/search`)，返回指定查询的全文摘要内容
5. 当 Brave API 调用失败时（网络错误、API 限额等），工具应返回清晰的错误信息（`is_error=True`）

### 需求 2 - Session 分享功能

**用户故事：** 作为用户，我希望能将某个 session 分享给同事查看，以便他们了解 Agent 的工作过程和结果。

#### 验收标准

1. 当用户在 session 详情中开启"分享"开关时，该 session 的 `shared` 标志应设为 `True`
2. 当 session 已开启分享时，任何已登录用户通过 session URL（`/session/{id}`）访问该 session 时，应能只读查看历史消息和实时流
3. 当 session 未开启分享（或分享已关闭）时，非拥有者访问该 session 应返回 403
4. 当被分享的用户查看 session 时，不应出现消息输入框，且不应能发送消息
5. 当被分享的用户通过 Socket.IO 订阅已分享 session 时，应能接收实时事件流（`turn:start`、`turn:patch`、`turn:end`）
6. Session 拥有者应能随时关闭分享（将 `shared` 设为 `False`）

### 需求 3 - Grep 工具增强

**用户故事：** 作为 Agent 的使用者，我希望文本搜索工具更快、功能更强，并且默认行为更符合预期（忽略隐藏文件、显示搜索路径）。

#### 验收标准

1. Grep 工具应使用 Python ripgrep 绑定库替代当前的纯 Python 逐行搜索实现
2. Grep 搜索结果中应包含搜索路径信息（即实际搜索了哪个目录）
3. 当未指定搜索路径时，默认搜索路径应为 workspace 根目录（即 `workspace/{session_id}`）
4. Grep 应默认忽略以 `.` 开头的隐藏文件和目录
5. 当用户显式指定包含隐藏文件的路径时，应搜索该路径下的所有文件（包括隐藏文件）
