# 请求基线：baseline

- 各场景的来源（前端 commit、后端版本、生成时间）见下表；过滤重跑只会替换被选中的场景，其余场景保留原来的来源。
- 分组规则：方法 + 路径模板（会话 ID、UUID、数字 ID、长随机串归一为 `:id`，查询参数不进分组键）。字节为响应体传输大小（压缩后）。

| 场景 | HTTP 请求 | 其中 /api | socket.io HTTP | 响应字节 | WS 收帧 | 来源 | 生成时间 | 最后一次运行产出 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| S1 冷启动进入 /chat | 128 | 23 | 4 | 1.65 MB | 3 | `12ad8df4b` @ 后端 `2610.0.1`，config/public 503 | 2026-09-23T22:37:55.521Z | 否（沿用之前运行） |
| S2 直接打开空闲会话 /chat/:id | 150 | 46 | 4 | 1.74 MB | 7 | `12ad8df4b` @ 后端 `2610.0.1`，config/public 503 | 2026-09-23T22:38:16.185Z | 否（沿用之前运行） |
| S3 侧栏点击在两个会话间来回切换 3 次 | 139 | 138 | 0 | 528.0 KB | 13 | `12ad8df4b` @ 后端 `2610.0.1`，config/public 503 | 2026-09-23T22:39:38.259Z | 否（沿用之前运行） |
| S4 首页发送一条消息后会话运行 60 秒 | 47 | 47 | 0 | 23.7 KB | 43 | `33bdfbe8c` @ 后端 `2610.0.1`，config/public 503 | 2026-09-23T23:52:48.859Z | 否（沿用之前运行） |
| S5 打开软件工厂项目列表 /projects | 124 | 21 | 4 | 1.61 MB | 2 | `49053efa6` @ 后端 `2610.0.1`，config/public 503 | 2026-09-24T03:13:43.586Z | 是 |
| S6 打开软件工厂项目对话并停留 | 158 | 47 | 4 | 1.75 MB | 7 | `49053efa6` @ 后端 `2610.0.1`，config/public 503 | 2026-09-24T03:14:28.725Z | 是 |

## S1 冷启动进入 /chat

全新上下文（只有登录 cookie），打开 /chat，记录到网络静默 5s。

记录时长 8.4s，共 128 个 HTTP 请求，响应 1.65 MB。

来源：前端 `12ad8df4b` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-23T22:37:55.521Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 23 | 7.0 KB |
| socket.io HTTP（握手/轮询） | 4 | 278 B |
| 页面文档 | 1 | 4.2 KB |
| 静态资源 | 98 | 1.64 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 3 / 发 2 | 收 39 B / 发 7 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.3s | 503×3 |
| `GET /api/sessions` | api | 2 | 4.1 KB | 0.3s | 0.4s | 200×2 |
| `GET /config.json` | api | 2 | 678 B | 0.0s | 0.2s | 200×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 86 B | 0.2s | 0.3s | 200×2 |
| `GET /api/chat-groups` | api | 2 | 74 B | 0.3s | 0.4s | 200×2 |
| `GET /chat` | document | 1 | 4.2 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/auth/me` | api | 1 | 886 B | 0.2s | 0.2s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.3s | 0.3s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.2s | 0.2s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.2s | 0.2s | 200×1 |
| `POST /api/site-visits` | api | 1 | 135 B | 1.2s | 1.2s | 202×1 |
| `GET /api/skill-store/stats` | api | 1 | 94 B | 0.3s | 0.3s | 200×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.2s | 0.2s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.0s | 0.0s | 200×1 |
| `GET /api/scenarios` | api | 1 | 37 B | 0.3s | 0.3s | 200×1 |
| `GET /api/users/me/config/logos` | api | 1 | 29 B | 0.3s | 0.3s | 200×1 |
| `GET /api/users/me/preferences/sandbox.persistent_default` | api | 1 | 18 B | 0.2s | 0.2s | 200×1 |
| `GET /api/user/preferences/llm.model_thinking_preferences` | api | 1 | 15 B | 0.3s | 0.3s | 200×1 |
| `GET /api/user/preferences/preferred_model` | api | 1 | 15 B | 0.3s | 0.3s | 200×1 |
| `GET /api/user/preferences/ui.nav_store_group` | api | 1 | 15 B | 0.3s | 0.3s | 200×1 |
| `GET /api/user/preferences/ui.notify_task_done` | api | 1 | 15 B | 0.2s | 0.2s | 200×1 |
| `GET /api/user/preferences/ui.notify_task_done.system` | api | 1 | 15 B | 0.2s | 0.2s | 200×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 97 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/agent-[hash].js` | 1 | 358.5 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 331.9 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 171.2 KB |
| `GET /images/logo-icon.png` | 1 | 144.3 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 79.8 KB |
| `GET /assets/index-[hash].js` | 1 | 73.5 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 40.9 KB |
| `GET /assets/VideoPreview-[hash].js` | 1 | 22.8 KB |

</details>

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[engine 3]` | 1 | 6 B |
| `[socket 0]` | 1 | 32 B |
| `[engine 6]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `[engine 2]` | 1 |
| `[engine 5]` | 1 |

时间标记：输入框可见 @ 0.3s

## S2 直接打开空闲会话 /chat/:id

全新上下文，深链打开空闲会话，记录到网络静默 5s。

记录时长 20.6s，共 150 个 HTTP 请求，响应 1.74 MB。

来源：前端 `12ad8df4b` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-23T22:38:16.185Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 46 | 102.6 KB |
| socket.io HTTP（握手/轮询） | 4 | 278 B |
| 页面文档 | 1 | 4.2 KB |
| 静态资源 | 97 | 1.64 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 7 / 发 6 | 收 500 B / 发 312 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/sessions/:id/app-mirror/health` | api | 5 | 810 B | 0.4s | 12.8s | 200×5 |
| `GET /api/sessions/:id/turns` | api | 4 | 91.0 KB | 0.4s | 0.7s | 200×4 |
| `GET /api/sessions/:id` | api | 4 | 4.4 KB | 0.3s | 0.7s | 200×4 |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.2s | 503×3 |
| `GET /config.json` | api | 2 | 678 B | 0.0s | 0.2s | 200×2 |
| `GET /api/sessions/:id/ls/` | api | 2 | 650 B | 0.4s | 0.4s | 200×2 |
| `GET /api/sessions/:id/turn-index` | api | 2 | 550 B | 0.4s | 0.5s | 200×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 86 B | 0.3s | 0.3s | 200×2 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 2 | 78 B | 0.4s | 15.5s | 200×2 |
| `GET /api/sessions/:id/tasks` | api | 2 | 74 B | 0.5s | 0.6s | 200×2 |
| `GET /chat/:id` | document | 1 | 4.2 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/sessions` | api | 1 | 2.1 KB | 0.4s | 0.4s | 200×1 |
| `GET /api/auth/me` | api | 1 | 886 B | 0.2s | 0.2s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.4s | 0.4s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.3s | 0.3s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.3s | 0.3s | 200×1 |
| `GET /api/sessions/:id/browser/health` | api | 1 | 134 B | 0.4s | 0.4s | 200×1 |
| `POST /api/site-visits` | api | 1 | 134 B | 1.2s | 1.2s | 202×1 |
| `GET /api/sessions/:id/check-skill-file` | api | 1 | 52 B | 0.4s | 0.4s | 200×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.3s | 0.3s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.0s | 0.0s | 200×1 |
| `GET /api/chat-groups` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/background-tasks` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/feedback` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/users/me/config/logos` | api | 1 | 29 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/files/.agent%2Fscenario%2Fconfig.json` | api | 1 | 28 B | 0.4s | 0.4s | 404×1 |
| `GET /api/users/me/preferences/sandbox.persistent_default` | api | 1 | 18 B | 0.3s | 0.3s | 200×1 |
| `GET /api/user/preferences/llm.model_thinking_preferences` | api | 1 | 15 B | 0.4s | 0.4s | 200×1 |
| `GET /api/user/preferences/preferred_model` | api | 1 | 15 B | 0.4s | 0.4s | 200×1 |
| `GET /api/user/preferences/ui.hide_todo` | api | 1 | 15 B | 0.4s | 0.4s | 200×1 |
| `GET /api/user/preferences/ui.nav_store_group` | api | 1 | 15 B | 0.4s | 0.4s | 200×1 |
| `GET /api/user/preferences/ui.notify_task_done` | api | 1 | 15 B | 0.3s | 0.3s | 200×1 |
| `GET /api/user/preferences/ui.notify_task_done.system` | api | 1 | 15 B | 0.3s | 0.3s | 200×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 96 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/agent-[hash].js` | 1 | 358.5 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 331.9 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 171.2 KB |
| `GET /images/logo-icon.png` | 1 | 144.3 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 79.8 KB |
| `GET /assets/index-[hash].js` | 1 | 73.5 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 40.9 KB |
| `GET /assets/VideoPreview-[hash].js` | 1 | 22.8 KB |

</details>

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[ack]` | 4 | 461 B |
| `[engine 3]` | 1 | 6 B |
| `[socket 0]` | 1 | 32 B |
| `[engine 6]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `chat:queue:list` | 3 |
| `[engine 2]` | 1 |
| `[engine 5]` | 1 |
| `session:subscribe` | 1 |

时间标记：侧栏可见 @ 0.6s

## S3 侧栏点击在两个会话间来回切换 3 次

先打开会话 A 并等静默（不计入），然后侧栏点击 A→B→A 共 3 轮（6 次切换），每次切换后等静默 5s。

记录时长 61.4s，共 139 个 HTTP 请求，响应 528.0 KB。

来源：前端 `12ad8df4b` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-23T22:39:38.259Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 138 | 528.0 KB |
| 静态资源 | 1 | 0 B |
| WebSocket 帧（窗口内新建 0 条连接） | 收 13 / 发 19 | 收 1.3 KB / 发 1.5 KB |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/config/public` | api | 18 | 990 B | 0.3s | 56.4s | 503×18 |
| `GET /api/sessions/:id` | api | 14 | 15.4 KB | 0.1s | 53.4s | 200×14 |
| `GET /api/sessions/:id/turns` | api | 13 | 486.3 KB | 0.3s | 53.5s | 200×13 |
| `GET /api/sessions/:id/ls/` | api | 12 | 3.8 KB | 0.3s | 53.3s | 200×12 |
| `GET /api/sessions/:id/app-mirror/health` | api | 10 | 1.6 KB | 0.3s | 53.3s | 200×10 |
| `GET /api/sessions/:id/check-skill-file` | api | 10 | 510 B | 0.3s | 53.3s | 200×10 |
| `GET /api/sessions/:id/turn-index` | api | 7 | 2.5 KB | 0.3s | 53.3s | 200×7 |
| `GET /api/sessions` | api | 6 | 12.4 KB | 0.3s | 53.3s | 200×6 |
| `GET /api/config/models` | api | 6 | 2.5 KB | 0.3s | 53.3s | 200×6 |
| `POST /api/site-visits` | api | 6 | 810 B | 1.1s | 54.3s | 202×6 |
| `GET /api/sessions/:id/background-tasks` | api | 6 | 218 B | 0.3s | 53.3s | 200×6 |
| `GET /api/sessions/:id/feedback` | api | 6 | 218 B | 0.3s | 53.3s | 200×6 |
| `GET /api/sessions/:id/tasks` | api | 6 | 218 B | 0.4s | 53.3s | 200×6 |
| `GET /api/chat-groups` | api | 6 | 210 B | 0.3s | 53.3s | 200×6 |
| `GET /api/sessions/:id/files/.agent%2Fscenario%2Fconfig.json` | api | 6 | 168 B | 0.3s | 53.3s | 404×6 |
| `GET /api/sessions/:id/browser/health` | api | 2 | 268 B | 0.3s | 53.3s | 200×2 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 2 | 78 B | 0.3s | 15.4s | 200×2 |
| `GET /api/user/preferences/ui.hide_todo` | api | 1 | 15 B | 45.2s | 45.2s | 200×1 |
| `GET /api/user/preferences/ui.nav_store_group` | api | 1 | 15 B | 45.2s | 45.2s | 200×1 |

<details><summary>静态资源 1 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /images/logo-icon.png` | 1 | 0 B |

</details>

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[ack]` | 12 | 1.3 KB |
| `[ping]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `session:subscribe` | 12 |
| `chat:queue:list` | 6 |
| `[pong]` | 1 |

时间标记：第1轮 → B @ 0.2s；第1轮 → A @ 20.6s；第2轮 → B @ 28.8s；第2轮 → A @ 37.0s；第3轮 → B @ 45.2s；第3轮 → A @ 53.4s

## S4 首页发送一条消息后会话运行 60 秒

全新上下文打开 /chat 并等静默（不计入），在首页输入框发送一条会触发工具调用的消息，记录发送后 60s。包含新建会话本身的请求。

记录时长 60.0s，共 47 个 HTTP 请求，响应 23.7 KB。

来源：前端 `33bdfbe8c` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-23T23:52:48.859Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 47 | 23.7 KB |
| WebSocket 帧（窗口内新建 0 条连接） | 收 43 / 发 9 | 收 147.7 KB / 发 656 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/sessions/:id/app-mirror/health` | api | 9 | 1.4 KB | 0.4s | 23.1s | 200×9 |
| `GET /api/sessions/:id` | api | 6 | 6.3 KB | 0.4s | 10.9s | 200×6 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 4 | 156 B | 0.4s | 45.7s | 200×4 |
| `GET /api/sessions/:id/ls/` | api | 4 | 12 B | 0.4s | 10.9s | 200×4 |
| `GET /api/sessions/:id/turns` | api | 3 | 13.4 KB | 0.4s | 10.9s | 200×3 |
| `GET /api/sessions/:id/turn-index` | api | 3 | 502 B | 0.4s | 3.3s | 200×3 |
| `GET /api/config/public` | api | 3 | 165 B | 0.4s | 3.4s | 503×3 |
| `GET /api/sessions/:id/check-skill-file` | api | 2 | 104 B | 0.4s | 10.9s | 200×2 |
| `GET /api/chat-groups` | api | 2 | 74 B | 0.3s | 0.3s | 200×2 |
| `GET /api/sessions` | api | 1 | 665 B | 0.3s | 0.3s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.4s | 0.4s | 200×1 |
| `POST /api/site-visits` | api | 1 | 135 B | 1.3s | 1.3s | 202×1 |
| `GET /api/sessions/:id/browser/health` | api | 1 | 134 B | 0.4s | 0.4s | 200×1 |
| `POST /api/sessions` | api | 1 | 76 B | 0.1s | 0.1s | 200×1 |
| `POST /api/observability/frontend` | api | 1 | 47 B | 7.8s | 7.8s | 200×1 |
| `GET /api/sessions/:id/background-tasks` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/feedback` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/tasks` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/files/.agent%2Fscenario%2Fconfig.json` | api | 1 | 28 B | 0.4s | 0.4s | 404×1 |
| `GET /api/user/preferences/ui.hide_todo` | api | 1 | 15 B | 0.4s | 0.4s | 200×1 |

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `turn:events` | 30 | 144.7 KB |
| `turn:timing` | 5 | 847 B |
| `[ack]` | 3 | 251 B |
| `session:created` | 1 | 62 B |
| `session:updated` | 1 | 182 B |
| `chat:start` | 1 | 697 B |
| `chat:end` | 1 | 1000 B |
| `[ping]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `[ack]` | 5 |
| `chat:queue:list` | 1 |
| `session:subscribe` | 1 |
| `chat:send` | 1 |
| `[pong]` | 1 |

时间标记：发送 @ 0.1s；进入会话页 @ 0.3s

## S5 打开软件工厂项目列表 /projects

全新上下文（合成账号），打开 /projects，记录到网络静默 5s。

记录时长 8.4s，共 124 个 HTTP 请求，响应 1.61 MB。

来源：前端 `49053efa6` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-24T03:13:43.586Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 21 | 27.6 KB |
| socket.io HTTP（握手/轮询） | 4 | 309 B |
| 页面文档 | 1 | 4.1 KB |
| 静态资源 | 96 | 1.58 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 2 / 发 2 | 收 7 B / 发 7 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.3s | 503×3 |
| `GET /config.json` | api | 2 | 673 B | 0.0s | 0.2s | 200×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 117 B | 0.3s | 0.3s | 200×2 |
| `GET /api/sessions/:id/messages` | api | 1 | 17.3 KB | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id` | api | 1 | 5.1 KB | 0.4s | 0.4s | 200×1 |
| `GET /projects` | document | 1 | 4.1 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/sessions` | api | 1 | 914 B | 0.3s | 0.3s | 200×1 |
| `GET /api/auth/me` | api | 1 | 889 B | 0.2s | 0.2s | 200×1 |
| `GET /api/agent-board/projects/:id/board-tasks` | api | 1 | 530 B | 0.3s | 0.3s | 200×1 |
| `GET /api/agent-board/projects` | api | 1 | 470 B | 0.3s | 0.3s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.3s | 0.3s | 200×1 |
| `GET /api/agent-board/projects/:id/sessions` | api | 1 | 394 B | 0.3s | 0.3s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.2s | 0.2s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.2s | 0.2s | 200×1 |
| `POST /api/site-visits` | api | 1 | 135 B | 1.2s | 1.2s | 202×1 |
| `GET /api/published-apps/online-summary` | api | 1 | 92 B | 0.3s | 0.3s | 200×1 |
| `GET /api/app-dev/templates` | api | 1 | 76 B | 0.3s | 0.3s | 200×1 |
| `GET /api/user/preferences` | api | 1 | 53 B | 0.2s | 0.2s | 404×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.3s | 0.3s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.1s | 0.1s | 200×1 |
| `GET /api/agent-board/assignable-users` | api | 1 | 37 B | 0.3s | 0.3s | 200×1 |
| `GET /api/agent-board/drafts` | api | 1 | 37 B | 0.3s | 0.3s | 200×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 95 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/agent-[hash].js` | 1 | 358.2 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 343.2 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 175.8 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 102.0 KB |
| `GET /assets/index-[hash].js` | 1 | 73.6 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 40.9 KB |
| `GET /assets/AppDevPage-[hash].js` | 1 | 32.2 KB |
| `GET /fonts/geistmono-5.woff2` | 1 | 22.6 KB |

</details>

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[engine 3]` | 1 | 6 B |
| `[engine 6]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `[engine 2]` | 1 |
| `[engine 5]` | 1 |

时间标记：输入框可见 @ 0.3s

## S6 打开软件工厂项目对话并停留

全新上下文（合成账号），深链打开 /p/:id/chat，从导航起记录 45s（含轮询）。

记录时长 45.0s，共 158 个 HTTP 请求，响应 1.75 MB。

来源：前端 `49053efa6` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-24T03:14:28.725Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 47 | 103.0 KB |
| socket.io HTTP（握手/轮询） | 4 | 278 B |
| 页面文档 | 1 | 4.1 KB |
| 静态资源 | 104 | 1.64 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 7 / 发 7 | 收 444 B / 发 354 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/agent-board/projects/:id/board-tasks` | api | 5 | 2.6 KB | 0.4s | 40.7s | 200×5 |
| `GET /api/sessions/:id/app-mirror/health` | api | 5 | 805 B | 0.5s | 12.9s | 200×5 |
| `GET /api/sessions/:id/turns` | api | 4 | 71.4 KB | 0.5s | 0.7s | 200×4 |
| `GET /api/sessions/:id` | api | 4 | 20.6 KB | 0.5s | 0.7s | 200×4 |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.3s | 503×3 |
| `GET /api/agent-board/projects` | api | 2 | 940 B | 0.4s | 0.4s | 200×2 |
| `GET /api/agent-board/projects/:id` | api | 2 | 845 B | 0.3s | 0.4s | 200×2 |
| `GET /api/sessions/:id/turn-index` | api | 2 | 691 B | 0.5s | 0.5s | 200×2 |
| `GET /config.json` | api | 2 | 668 B | 0.0s | 0.2s | 200×2 |
| `GET /api/published-apps/online-summary` | api | 2 | 184 B | 0.4s | 30.4s | 200×2 |
| `GET /api/user/preferences` | api | 2 | 116 B | 0.3s | 0.5s | 404×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 86 B | 0.3s | 0.3s | 200×2 |
| `GET /p/:id/chat` | document | 1 | 4.1 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/sessions` | api | 1 | 914 B | 0.4s | 0.4s | 200×1 |
| `GET /api/auth/me` | api | 1 | 889 B | 0.2s | 0.2s | 200×1 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 1 | 425 B | 0.5s | 0.5s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.5s | 0.5s | 200×1 |
| `GET /api/agent-board/projects/:id/sessions` | api | 1 | 394 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/ls/` | api | 1 | 384 B | 0.5s | 0.5s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.3s | 0.3s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.3s | 0.3s | 200×1 |
| `POST /api/site-visits` | api | 1 | 135 B | 1.2s | 1.2s | 202×1 |
| `GET /api/sessions/:id/browser/health` | api | 1 | 134 B | 0.5s | 0.5s | 200×1 |
| `GET /api/sessions/:id/check-skill-file` | api | 1 | 52 B | 0.5s | 0.5s | 200×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.3s | 0.3s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.0s | 0.0s | 200×1 |
| `GET /api/agent-board/drafts` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/background-tasks` | api | 1 | 37 B | 0.5s | 0.5s | 200×1 |
| `GET /api/sessions/:id/feedback` | api | 1 | 37 B | 0.5s | 0.5s | 200×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 102 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/agent-[hash].js` | 1 | 358.2 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 343.2 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 175.8 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 102.0 KB |
| `GET /assets/index-[hash].js` | 1 | 73.6 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/AgentBoardProjectPage-[hash].js` | 1 | 46.8 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 40.9 KB |
| `GET /assets/style-[hash].js` | 1 | 38.8 KB |

</details>

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[ack]` | 4 | 405 B |
| `[engine 3]` | 1 | 6 B |
| `[socket 0]` | 1 | 32 B |
| `[engine 6]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `agent-board:project:subscribe` | 2 |
| `chat:queue:list` | 2 |
| `[engine 2]` | 1 |
| `[engine 5]` | 1 |
| `session:subscribe` | 1 |

时间标记：输入框可见 @ 0.5s；首次静默 @ 18.0s

