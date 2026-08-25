# Blade Agent Mess Mode

`mess_mode` 记录一种直接多实例部署方式：nginx 作为唯一入口，后面挂多个完整 `blade-agent` 后端实例，不再单独部署 `cluster_mode` 里的 gateway 服务。

这个模式对应提交 `7a60bf7a8222edc3baad18` 引入的会话归属路由机制。浏览器请求可以先命中任意后端实例；如果请求里的会话实际属于另一个实例，当前实例会把 HTTP 或 Socket.IO 会话事件转发给会话 owner 实例。

## 路由机制

每个 `blade-agent` 实例启动时必须配置自己的服务地址：

```yaml
environment:
  BLADE_AGENT_SERVICE_URL: http://ba-a:8020
```

新会话创建后，后端会在共享的 `workspace/.sessions.db` 中记录：

```text
session_id -> BLADE_AGENT_SERVICE_URL
```

后续请求如果被 nginx 分发到了非 owner 实例，会触发后端内置转发：

- `/api/sessions/<session_id>/...` 由当前实例 HTTP proxy 到 owner 实例。
- `session:subscribe`、`chat:send`、`chat:stop` 等 Socket.IO 事件由当前实例连接 owner 实例后转发。
- owner 实例产生的流式事件再转回浏览器当前连接所在实例。

因此所有实例必须共享同一个 `/app/workspace` 卷，否则 `.sessions.db` 中的会话 owner 路由表不一致。

## Nginx 策略

`mess_mode/nginx/ba-nginx.conf` 不是简单地把所有请求扔进同一个 upstream，而是分成两类：

- `/api/` 和 `/frontend_config/` 使用 `random` upstream，均匀分散普通 HTTP 请求。
- `/socket.io/` 使用 `hash $blade_agent_socket_hash consistent`，优先按 `blade_token` cookie 做一致性 hash。

配置片段：

```nginx
map $cookie_blade_token $blade_agent_socket_hash {
    "" $remote_addr;
    default $cookie_blade_token;
}

upstream blade_agent_api_backend {
    random;
    server ba-a:8020;
    server ba-b:8020;
}

upstream blade_agent_socket_backend {
    hash $blade_agent_socket_hash consistent;
    server ba-a:8020;
    server ba-b:8020;
}
```

这里的 `blade_token` 是浏览器登录后的认证 cookie。Socket.IO 用它做稳定分片，可以让同一用户的长连接更稳定地落到同一实例；如果没有 cookie，则退回到 `$remote_addr`。后端的 session owner 路由仍然是最终兜底，负责处理“连接实例”和“会话 owner 实例”不一致的情况。

API 默认使用 `random` 是为了方便压测和容量验证：如果压测流量都来自同一台机器，按 IP hash 会把请求集中到一个后端，无法打满多实例。生产环境如果更看重同一来源的请求稳定落点，可以把 API upstream 改成按客户端 IP 或可信代理头一致性 hash：

```nginx
upstream blade_agent_api_backend {
    hash $remote_addr consistent;
    server ba-a:8020;
    server ba-b:8020;
}
```

如果 nginx 前面还有负载均衡器或反向代理，`$remote_addr` 可能只是上游代理地址，这时应先确认可信客户端 IP 来源，再考虑使用类似 `$http_x_forwarded_for` 的变量；否则会把大量用户流量错误集中到少数后端。

nginx 代理必须保留浏览器原始 Host：

```nginx
proxy_set_header Host $http_host;
```

不要改成 `$host`。`$http_host` 会保留外部端口，例如 `192.168.120.73:8020`，OAuth callback 才不会丢端口。

## 目录内容

- `nginx/ba-nginx.conf`：可用 `nginx -c /app/mess_mode/nginx/ba-nginx.conf` 直接加载的完整 nginx 配置。
- `examples/docker-compose.mess.yaml`：最小化 compose 示例，启动 1 个 nginx 和 2 个 ba 实例。

## Docker Compose 示例

示例文件：

```text
mess_mode/examples/docker-compose.mess.yaml
```

核心结构：

```yaml
services:
  ba-nginx:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    environment:
      BLADE_AGENT_HEALTHCHECK_URL: http://127.0.0.1:80/api/health
    command:
      - sh
      - -c
      - |
        exec nginx -c /app/mess_mode/nginx/ba-nginx.conf -g 'daemon off;'
    ports:
      - "8020:80"
    volumes:
      - ./configs.rendered/endpoints.json:/etc/blade/endpoints.json:ro

  ba-a:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    command: ["uvicorn", "blade_agent.server.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8020"]
    environment:
      BLADE_AGENT_SERVICE_URL: http://ba-a:8020
      BLADE_SERVICE_OAUTH_URL: http://bo:8080
      OAUTH_CONFIG_YAML_PATH: /app/oauth_config.yaml
    volumes:
      - ./configs.rendered/endpoints.json:/etc/blade/endpoints.json:ro
      - ./configs.rendered/oauth-ba.yaml:/app/oauth_config.yaml:ro
      - ./workspace:/app/workspace

  ba-b:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    command: ["uvicorn", "blade_agent.server.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8020"]
    environment:
      BLADE_AGENT_SERVICE_URL: http://ba-b:8020
      BLADE_SERVICE_OAUTH_URL: http://bo:8080
      OAUTH_CONFIG_YAML_PATH: /app/oauth_config.yaml
    volumes:
      - ./configs.rendered/endpoints.json:/etc/blade/endpoints.json:ro
      - ./configs.rendered/oauth-ba.yaml:/app/oauth_config.yaml:ro
      - ./workspace:/app/workspace
```

如果实例部署在多台机器上，`BLADE_AGENT_SERVICE_URL` 和 nginx upstream 都要改成其他实例可访问的内网地址：

```yaml
environment:
  BLADE_AGENT_SERVICE_URL: http://192.168.120.73:8021
```

```nginx
upstream blade_agent_api_backend {
    random;
    server 192.168.120.73:8021;
    server 192.168.120.74:8021;
}

upstream blade_agent_socket_backend {
    hash $blade_agent_socket_hash consistent;
    server 192.168.120.73:8021;
    server 192.168.120.74:8021;
}
```

## 和 cluster_mode 的区别

`cluster_mode`：

```text
浏览器 -> nginx -> gateway -> ba-a/ba-b/...
```

`mess_mode`：

```text
浏览器 -> nginx -> ba-a/ba-b/...
```

`mess_mode` 少一个 gateway 服务，部署链路更短；要求是每个 ba 实例都能访问其他实例的 `BLADE_AGENT_SERVICE_URL`，并且共享同一个工作区数据库。

## 本地脚本参考

`/Users/wangcongwu/workspace/python/start_work_mess.sh` 展示了本机开发形态：

- 前端 Vite 运行在 `5927`，通过 `VITE_BACKEND_URL=http://localhost:8020` 指向 nginx。
- 两个 ba 后端分别运行在 `8021` 和 `8022`。
- nginx 运行在 `8020`，API 随机分发，Socket.IO 按 `blade_token` cookie 一致性 hash。

## 部署检查项

- 每个 ba 实例设置唯一且互相可达的 `BLADE_AGENT_SERVICE_URL`。
- 每个 ba 实例设置 `BLADE_SERVICE_OAUTH_URL`，OAuth YAML 不再提供内部地址。
- nginx 与每个 ba 实例只读挂载同一份 `/etc/blade/endpoints.json`。
- 所有 ba 实例挂载同一个 `/app/workspace`，确保共享 `.sessions.db`。
- nginx 的 `/socket.io/` upstream 使用 `hash $blade_agent_socket_hash consistent`。
- nginx 代理请求使用 `proxy_set_header Host $http_host;`。
- 多机共享工作区需要先验证 SQLite 在共享存储上的锁行为。
