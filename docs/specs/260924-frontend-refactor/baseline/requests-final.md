# 请求基线：final

- 各场景的来源（前端 commit、后端版本、生成时间）见下表；过滤重跑只会替换被选中的场景，其余场景保留原来的来源。
- 分组规则：方法 + 路径模板（会话 ID、UUID、数字 ID、长随机串归一为 `:id`，查询参数不进分组键）。字节为响应体传输大小（压缩后）。

| 场景 | HTTP 请求 | 其中 /api | socket.io HTTP | 响应字节 | WS 收帧 | 来源 | 生成时间 | 最后一次运行产出 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| S1 冷启动进入 /chat | 129 | 17 | 4 | 1.65 MB | 3 | `1954d69be` @ 后端 `2610.0.1`，config/public 503 | 2026-09-25T04:44:25.665Z | 是 |
| S2 直接打开空闲会话 /chat/:id | 144 | 33 | 4 | 1.67 MB | 5 | `1954d69be` @ 后端 `2610.0.1`，config/public 503 | 2026-09-25T04:44:46.451Z | 是 |
| S3 侧栏点击在两个会话间来回切换 3 次 | 75 | 75 | 0 | 66.2 KB | 3 | `1954d69be` @ 后端 `2610.0.1`，config/public 503 | 2026-09-25T04:45:58.014Z | 是 |
| S4 首页发送一条消息后会话运行 60 秒 | 38 | 38 | 0 | 34.7 KB | 38 | `1954d69be` @ 后端 `2610.0.1`，config/public 503 | 2026-09-25T04:47:06.472Z | 是 |
| S5 打开软件工厂项目列表 /projects | 137 | 18 | 4 | 1.57 MB | 3 | `1954d69be` @ 后端 `2610.0.1`，config/public 503 | 2026-09-25T04:47:18.463Z | 是 |
| S6 打开软件工厂项目对话并停留 | 163 | 35 | 4 | 1.67 MB | 4 | `1954d69be` @ 后端 `2610.0.1`，config/public 503 | 2026-09-25T04:48:03.576Z | 是 |

## S1 冷启动进入 /chat

全新上下文（只有登录 cookie），打开 /chat，记录到网络静默 5s。

记录时长 8.3s，共 129 个 HTTP 请求，响应 1.65 MB。

来源：前端 `1954d69be` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-25T04:44:25.665Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 17 | 5.1 KB |
| socket.io HTTP（握手/轮询） | 4 | 278 B |
| 页面文档 | 1 | 4.3 KB |
| 静态资源 | 105 | 1.64 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 3 / 发 2 | 收 39 B / 发 7 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.3s | 503×3 |
| `GET /config.json` | api | 2 | 673 B | 0.0s | 0.2s | 200×2 |
| `GET /api/user/preferences` | api | 2 | 116 B | 0.2s | 0.3s | 404×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 86 B | 0.3s | 0.3s | 200×2 |
| `GET /chat` | document | 1 | 4.3 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/sessions` | api | 1 | 2.2 KB | 0.3s | 0.3s | 200×1 |
| `GET /api/auth/me` | api | 1 | 888 B | 0.2s | 0.2s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.3s | 0.3s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.2s | 0.2s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.2s | 0.2s | 200×1 |
| `POST /api/site-visits` | api | 1 | 135 B | 1.2s | 1.2s | 202×1 |
| `GET /api/skill-store/stats` | api | 1 | 94 B | 0.3s | 0.3s | 200×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.3s | 0.3s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.1s | 0.1s | 200×1 |
| `GET /api/chat-groups` | api | 1 | 37 B | 0.3s | 0.3s | 200×1 |
| `GET /api/scenarios` | api | 1 | 33 B | 0.3s | 0.3s | 200×1 |
| `GET /api/users/me/config/logos` | api | 1 | 29 B | 0.3s | 0.3s | 200×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 98 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/internal-[hash].js` | 1 | 379.5 KB |
| `GET /assets/agent-[hash].js` | 1 | 251.8 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 176.0 KB |
| `GET /images/logo-icon.png` | 1 | 144.3 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 102.2 KB |
| `GET /assets/index-[hash].js` | 1 | 73.6 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 44.9 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 40.1 KB |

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

记录时长 20.5s，共 144 个 HTTP 请求，响应 1.67 MB。

来源：前端 `1954d69be` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-25T04:44:46.451Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 33 | 31.1 KB |
| socket.io HTTP（握手/轮询） | 4 | 278 B |
| 页面文档 | 1 | 4.3 KB |
| 静态资源 | 104 | 1.64 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 5 / 发 4 | 收 264 B / 发 200 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/sessions/:id/app-mirror/health` | api | 5 | 815 B | 0.4s | 12.7s | 200×5 |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.3s | 503×3 |
| `GET /config.json` | api | 2 | 673 B | 0.0s | 0.2s | 200×2 |
| `GET /api/sessions/:id/ls/` | api | 2 | 650 B | 0.4s | 0.4s | 200×2 |
| `GET /api/sessions/:id/turn-index` | api | 2 | 550 B | 0.4s | 0.6s | 200×2 |
| `GET /api/user/preferences` | api | 2 | 116 B | 0.3s | 0.3s | 404×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 86 B | 0.3s | 0.3s | 200×2 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 2 | 78 B | 0.4s | 15.4s | 200×2 |
| `GET /api/sessions/:id/turns` | api | 1 | 22.7 KB | 0.4s | 0.4s | 200×1 |
| `GET /chat/:id` | document | 1 | 4.3 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/sessions` | api | 1 | 2.2 KB | 0.3s | 0.3s | 200×1 |
| `GET /api/sessions/:id` | api | 1 | 1.1 KB | 0.3s | 0.3s | 200×1 |
| `GET /api/auth/me` | api | 1 | 888 B | 0.2s | 0.2s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.4s | 0.4s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.3s | 0.3s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.3s | 0.3s | 200×1 |
| `POST /api/site-visits` | api | 1 | 136 B | 1.2s | 1.2s | 202×1 |
| `GET /api/sessions/:id/browser/health` | api | 1 | 134 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/check-skill-file` | api | 1 | 52 B | 0.4s | 0.4s | 200×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.3s | 0.3s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.0s | 0.0s | 200×1 |
| `GET /api/chat-groups` | api | 1 | 37 B | 0.3s | 0.3s | 200×1 |
| `GET /api/sessions/:id/background-tasks` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/feedback` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/users/me/config/logos` | api | 1 | 29 B | 0.3s | 0.3s | 200×1 |
| `GET /api/sessions/:id/files/.agent%2Fscenario%2Fconfig.json` | api | 1 | 28 B | 0.4s | 0.4s | 404×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 97 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/internal-[hash].js` | 1 | 379.5 KB |
| `GET /assets/agent-[hash].js` | 1 | 251.8 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 176.0 KB |
| `GET /images/logo-icon.png` | 1 | 144.3 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 102.2 KB |
| `GET /assets/index-[hash].js` | 1 | 73.6 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 44.9 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 40.1 KB |

</details>

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[ack]` | 2 | 225 B |
| `[engine 3]` | 1 | 6 B |
| `[socket 0]` | 1 | 32 B |
| `[engine 6]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `[engine 2]` | 1 |
| `[engine 5]` | 1 |
| `session:subscribe` | 1 |
| `chat:queue:list` | 1 |

时间标记：侧栏可见 @ 0.4s

## S3 侧栏点击在两个会话间来回切换 3 次

先打开会话 A 并等静默（不计入），然后侧栏点击 A→B→A 共 3 轮（6 次切换），每次切换后等静默 5s。

记录时长 50.9s，共 75 个 HTTP 请求，响应 66.2 KB。

来源：前端 `1954d69be` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-25T04:45:58.014Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 75 | 66.2 KB |
| WebSocket 帧（窗口内新建 0 条连接） | 收 3 / 发 3 | 收 226 B / 发 194 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/sessions/:id/app-mirror/health` | api | 10 | 1.6 KB | 0.2s | 44.9s | 200×10 |
| `GET /api/sessions/:id/check-skill-file` | api | 10 | 520 B | 0.2s | 44.9s | 200×10 |
| `GET /api/sessions/:id/turn-index` | api | 7 | 2.5 KB | 0.2s | 44.9s | 200×7 |
| `GET /api/config/models` | api | 6 | 2.5 KB | 0.2s | 44.9s | 200×6 |
| `GET /api/sessions/:id/ls/` | api | 6 | 1.9 KB | 0.2s | 38.8s | 200×6 |
| `POST /api/site-visits` | api | 6 | 816 B | 1.1s | 45.9s | 202×6 |
| `GET /api/user/preferences` | api | 6 | 343 B | 0.2s | 44.9s | 404×6 |
| `GET /api/sessions/:id/feedback` | api | 6 | 222 B | 0.2s | 44.9s | 200×6 |
| `GET /api/sessions/:id/files/.agent%2Fscenario%2Fconfig.json` | api | 6 | 168 B | 0.2s | 44.9s | 404×6 |
| `GET /api/sessions/:id` | api | 3 | 3.3 KB | 0.2s | 38.8s | 200×3 |
| `GET /api/sessions/:id/background-tasks` | api | 3 | 107 B | 0.2s | 38.8s | 200×3 |
| `GET /api/sessions/:id/turns` | api | 2 | 51.9 KB | 0.2s | 0.6s | 200×2 |
| `GET /api/sessions/:id/browser/health` | api | 2 | 268 B | 0.2s | 44.9s | 200×2 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 2 | 78 B | 0.2s | 15.4s | 200×2 |

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[ack]` | 2 | 225 B |
| `[ping]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `session:subscribe` | 1 |
| `chat:queue:list` | 1 |
| `[pong]` | 1 |

时间标记：第1轮 → B @ 0.2s；第1轮 → A @ 20.5s；第2轮 → B @ 26.6s；第2轮 → A @ 32.7s；第3轮 → B @ 38.8s；第3轮 → A @ 44.9s

## S4 首页发送一条消息后会话运行 60 秒

全新上下文打开 /chat 并等静默（不计入），在首页输入框发送一条会触发工具调用的消息，记录发送后 60s。包含新建会话本身的请求。

记录时长 60.0s，共 38 个 HTTP 请求，响应 34.7 KB。

来源：前端 `1954d69be` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-25T04:47:06.472Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 38 | 34.7 KB |
| WebSocket 帧（窗口内新建 0 条连接） | 收 38 / 发 7 | 收 150.5 KB / 发 660 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/sessions/:id/app-mirror/health` | api | 9 | 1.4 KB | 0.4s | 20.0s | 200×9 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 4 | 152 B | 0.4s | 45.6s | 200×4 |
| `GET /api/sessions/:id/ls/` | api | 4 | 12 B | 0.4s | 7.7s | 200×4 |
| `GET /api/sessions/:id/turns` | api | 3 | 26.3 KB | 0.4s | 7.8s | 200×3 |
| `GET /api/sessions/:id/turn-index` | api | 3 | 500 B | 0.4s | 1.8s | 200×3 |
| `GET /api/sessions` | api | 2 | 4.1 KB | 0.4s | 0.4s | 200×2 |
| `GET /api/user/preferences` | api | 2 | 116 B | 0.4s | 7.7s | 404×2 |
| `GET /api/sessions/:id/check-skill-file` | api | 2 | 104 B | 0.4s | 7.7s | 200×2 |
| `GET /api/sessions/:id` | api | 1 | 1.0 KB | 0.4s | 0.4s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.4s | 0.4s | 200×1 |
| `POST /api/site-visits` | api | 1 | 136 B | 1.4s | 1.4s | 202×1 |
| `GET /api/sessions/:id/browser/health` | api | 1 | 134 B | 0.4s | 0.4s | 200×1 |
| `POST /api/sessions` | api | 1 | 76 B | 0.1s | 0.1s | 200×1 |
| `GET /api/chat-groups` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/background-tasks` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/feedback` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/files/.agent%2Fscenario%2Fconfig.json` | api | 1 | 28 B | 0.4s | 0.4s | 404×1 |

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `turn:events` | 27 | 147.9 KB |
| `[ack]` | 3 | 251 B |
| `turn:timing` | 3 | 505 B |
| `session:created` | 1 | 62 B |
| `chat:start` | 1 | 695 B |
| `session:updated` | 1 | 164 B |
| `chat:end` | 1 | 979 B |
| `[ping]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `[ack]` | 3 |
| `session:subscribe` | 1 |
| `chat:queue:list` | 1 |
| `chat:send` | 1 |
| `[pong]` | 1 |

时间标记：发送 @ 0.1s；进入会话页 @ 0.4s

## S5 打开软件工厂项目列表 /projects

全新上下文（合成账号），打开 /projects，记录到网络静默 5s。

记录时长 8.4s，共 137 个 HTTP 请求，响应 1.57 MB。

来源：前端 `1954d69be` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-25T04:47:18.463Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 18 | 3.9 KB |
| socket.io HTTP（握手/轮询） | 4 | 278 B |
| 页面文档 | 1 | 4.3 KB |
| 静态资源 | 112 | 1.56 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 3 / 发 2 | 收 39 B / 发 7 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.3s | 503×3 |
| `GET /config.json` | api | 2 | 673 B | 0.0s | 0.2s | 200×2 |
| `GET /api/user/preferences` | api | 2 | 116 B | 0.3s | 0.3s | 404×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 86 B | 0.3s | 0.3s | 200×2 |
| `GET /projects` | document | 1 | 4.3 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/auth/me` | api | 1 | 887 B | 0.2s | 0.2s | 200×1 |
| `GET /api/agent-board/projects/:id/board-tasks` | api | 1 | 525 B | 0.4s | 0.4s | 200×1 |
| `GET /api/agent-board/projects` | api | 1 | 470 B | 0.3s | 0.3s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.3s | 0.3s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.3s | 0.3s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.3s | 0.3s | 200×1 |
| `POST /api/site-visits` | api | 1 | 136 B | 1.2s | 1.2s | 202×1 |
| `GET /api/published-apps/online-summary` | api | 1 | 87 B | 0.3s | 0.3s | 200×1 |
| `GET /api/app-dev/templates` | api | 1 | 76 B | 0.3s | 0.3s | 200×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.3s | 0.3s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.0s | 0.0s | 200×1 |
| `GET /api/agent-board/assignable-users` | api | 1 | 37 B | 0.3s | 0.3s | 200×1 |
| `GET /api/agent-board/drafts` | api | 1 | 37 B | 0.3s | 0.3s | 200×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 105 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/internal-[hash].js` | 1 | 379.5 KB |
| `GET /assets/agent-[hash].js` | 1 | 251.8 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 176.0 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 102.2 KB |
| `GET /assets/index-[hash].js` | 1 | 73.6 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 44.9 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 40.1 KB |
| `GET /assets/UnifiedShell-[hash].js` | 1 | 32.0 KB |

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

## S6 打开软件工厂项目对话并停留

全新上下文（合成账号），深链打开 /p/:id/chat，从导航起记录 45s（含轮询）。

记录时长 45.0s，共 163 个 HTTP 请求，响应 1.67 MB。

来源：前端 `1954d69be` @ 后端 `2610.0.1`，config/public 503；生成时间 2026-09-25T04:48:03.576Z。

| 类别 | 请求数 | 响应字节 |
| --- | ---: | ---: |
| 业务接口 /api | 35 | 35.4 KB |
| socket.io HTTP（握手/轮询） | 4 | 309 B |
| 页面文档 | 1 | 4.3 KB |
| 静态资源 | 121 | 1.64 MB |
| 外部域名 | 1 | 39 B |
| 其他 | 1 | 0 B |
| WebSocket 帧（窗口内新建 1 条连接） | 收 4 / 发 5 | 收 232 B / 发 252 B |

| 接口 | 类别 | 次数 | 响应字节 | 首次 | 末次 | 状态 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `GET /api/sessions/:id/app-mirror/health` | api | 5 | 815 B | 0.5s | 12.8s | 200×5 |
| `GET /api/config/public` | api | 3 | 165 B | 0.2s | 3.2s | 503×3 |
| `GET /api/sessions/:id` | api | 2 | 10.3 KB | 0.5s | 0.5s | 200×2 |
| `GET /api/sessions/:id/turn-index` | api | 2 | 696 B | 0.5s | 0.6s | 200×2 |
| `GET /config.json` | api | 2 | 678 B | 0.0s | 0.2s | 200×2 |
| `GET /api/published-apps/online-summary` | api | 2 | 184 B | 0.4s | 30.4s | 200×2 |
| `GET /socket.io/ [polling poll]` | socketio | 2 | 117 B | 0.3s | 0.3s | 200×2 |
| `GET /api/user/preferences` | api | 2 | 116 B | 0.3s | 0.5s | 404×2 |
| `GET /api/sessions/:id/turns` | api | 1 | 17.8 KB | 0.5s | 0.5s | 200×1 |
| `GET /p/:id/chat` | document | 1 | 4.3 KB | 0.0s | 0.0s | 200×1 |
| `GET /api/auth/me` | api | 1 | 887 B | 0.2s | 0.2s | 200×1 |
| `GET /api/agent-board/projects/:id/board-tasks` | api | 1 | 530 B | 0.4s | 0.4s | 200×1 |
| `GET /api/agent-board/projects` | api | 1 | 470 B | 0.4s | 0.4s | 200×1 |
| `GET /api/agent-board/projects/:id` | api | 1 | 425 B | 0.3s | 0.3s | 200×1 |
| `GET /api/agent-board/sessions/:id/task-container` | api | 1 | 425 B | 0.5s | 0.5s | 200×1 |
| `GET /api/config/models` | api | 1 | 424 B | 0.5s | 0.5s | 200×1 |
| `GET /api/agent-board/projects/:id/sessions` | api | 1 | 394 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/ls/` | api | 1 | 384 B | 0.5s | 0.5s | 200×1 |
| `GET /api/config` | api | 1 | 198 B | 0.2s | 0.2s | 200×1 |
| `GET /api/users/me/profile` | api | 1 | 172 B | 0.3s | 0.3s | 200×1 |
| `GET /socket.io/ [polling handshake]` | socketio | 1 | 148 B | 0.3s | 0.3s | 200×1 |
| `POST /api/site-visits` | api | 1 | 136 B | 1.2s | 1.2s | 202×1 |
| `GET /api/sessions/:id/browser/health` | api | 1 | 134 B | 0.5s | 0.5s | 200×1 |
| `GET /api/sessions/:id/background-tasks` | api | 1 | 91 B | 0.5s | 0.5s | 429×1 |
| `GET /api/sessions/:id/check-skill-file` | api | 1 | 52 B | 0.5s | 0.5s | 200×1 |
| `POST /socket.io/ [polling send]` | socketio | 1 | 44 B | 0.3s | 0.3s | 200×1 |
| `GET http://box/t.js` | external | 1 | 39 B | 0.0s | 0.0s | 200×1 |
| `GET /api/agent-board/drafts` | api | 1 | 37 B | 0.4s | 0.4s | 200×1 |
| `GET /api/sessions/:id/feedback` | api | 1 | 37 B | 0.5s | 0.5s | 200×1 |
| `GET /frontend_config/settings.json` | other | 1 | 0 B | 0.2s | 0.2s | failed×1 |

<details><summary>静态资源 113 个（按体积前 10）</summary>

| 资源 | 次数 | 响应字节 |
| --- | ---: | ---: |
| `GET /assets/internal-[hash].js` | 1 | 379.5 KB |
| `GET /assets/agent-[hash].js` | 1 | 251.8 KB |
| `GET /assets/markdown-renderer-[hash].js` | 1 | 225.0 KB |
| `GET /assets/index-[hash].css` | 1 | 176.0 KB |
| `GET /assets/PreviewPanel-[hash].js` | 1 | 102.2 KB |
| `GET /assets/index-[hash].js` | 1 | 73.6 KB |
| `GET /fonts/dmsans-1.woff2` | 1 | 61.3 KB |
| `GET /assets/RightPanel-[hash].js` | 1 | 44.9 KB |
| `GET /assets/bootstrap-[hash].js` | 1 | 40.1 KB |
| `GET /assets/AgentBoardProjectPage-[hash].js` | 1 | 39.0 KB |

</details>

| socket.io 事件（服务端→客户端） | 次数 | 字节 |
| --- | ---: | ---: |
| `[ack]` | 2 | 225 B |
| `[engine 3]` | 1 | 6 B |
| `[engine 6]` | 1 | 1 B |

| socket.io 事件（客户端→服务端） | 次数 |
| --- | ---: |
| `[engine 2]` | 1 |
| `[engine 5]` | 1 |
| `agent-board:project:subscribe` | 1 |
| `session:subscribe` | 1 |
| `chat:queue:list` | 1 |

时间标记：输入框可见 @ 0.5s；首次静默 @ 18.0s

