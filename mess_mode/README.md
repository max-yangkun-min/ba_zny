# Blade Agent Mess Mode

`mess_mode` 记录一种更轻量的多实例部署方式：多个完整 `blade-agent` 后端共享同一个工作区数据库，由 nginx 直接负载均衡 `/api` 和 `/socket.io`，不再单独部署 `cluster_mode` 里的 gateway 服务。

这个目录用于说明提交 `7a60bf7a8222edc3baad18` 引入的会话路由机制如何部署。该机制解决的问题是：浏览器请求可能先命中任意一个后端实例，但一个会话的运行状态、后台任务和 WebSocket 订阅需要回到创建该会话的实例处理。

## 机制说明

每个 `blade-agent` 实例启动时配置自己的内网可达地址：

```yaml
environment:
  BLADE_AGENT_SERVICE_URL: http://ba-a:8020
```

后端初始化时会把这个地址注册为当前服务地址。新会话创建后，服务会在共享的 `workspace/.sessions.db` 中记录：

```text
session_id -> BLADE_AGENT_SERVICE_URL
```

之后如果 nginx 把同一个会话的请求转发到了其他实例，该实例会查询共享路由表：

- `/api/sessions/<session_id>/...` 会被 HTTP 代理到会话 owner 实例。
- `session:subscribe`、`chat:send`、`chat:stop` 等 Socket.IO 会话事件会被代理到会话 owner 实例。
- owner 实例产生的流式事件会被转发回浏览器当前连接的实例，再由当前实例发给浏览器。

因此 nginx 可以使用普通负载均衡，不需要基于 cookie 或 IP 做粘性会话。唯一硬性要求是所有后端实例必须共享同一个 `workspace` 卷，因为 `.sessions.db` 是会话 owner 路由表和用户、会话元数据的共同存储。

## 目录内容

- `nginx/ba-nginx.conf`：前端静态资源 + `/api`、`/frontend_config`、`/socket.io` 的 nginx 负载均衡配置。
- `examples/docker-compose.mess.yaml`：最小化 compose 示例，展示同一份镜像如何分别跑 nginx 和多个 ba 实例。

`nginx/ba-nginx.conf` 使用 `proxy_set_header Host $http_host;`，不要改成 `$host`。`$http_host` 会保留浏览器访问时带的端口，例如 `192.168.120.73:8020`，OAuth callback 才不会丢失外部端口。

## 和 cluster_mode 的区别

`cluster_mode` 的入口是：

```text
浏览器 -> nginx -> gateway -> ba-a/ba-b/ba-c/ba-d
```

`mess_mode` 的入口是：

```text
浏览器 -> nginx -> ba-a/ba-b/ba-c/ba-d
```

这种方式少一个 gateway 容器，部署和排障更直接；代价是每个后端实例都必须能访问其他实例的 `BLADE_AGENT_SERVICE_URL`，并且所有实例必须共享同一个工作区数据库。

## Docker Compose 示例

下面示例使用同一份 `blade-agent` 镜像启动 4 个后端实例和 1 个 nginx。镜像需要包含已经构建好的前端产物，以及本目录中的 nginx 配置。可直接参考 `examples/docker-compose.mess.yaml`。

```yaml
services:
  ba-nginx:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    restart: unless-stopped
    depends_on:
      - ba-a
      - ba-b
      - ba-c
      - ba-d
    command:
      - sh
      - -c
      - |
        exec nginx -c /app/mess_mode/nginx/ba-nginx.conf -g 'daemon off;'
    ports:
      - "8020:80"

  ba-a:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    restart: unless-stopped
    command: ["uvicorn", "blade_agent.server.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8020"]
    environment:
      BLADE_AGENT_SERVICE_URL: http://ba-a:8020
      OAUTH_CONFIG_YAML_PATH: /app/oauth_config.yaml
    volumes:
      - ./configs.rendered/oauth-ba.yaml:/app/oauth_config.yaml:ro
      - ./workspace:/app/workspace

  ba-b:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    restart: unless-stopped
    command: ["uvicorn", "blade_agent.server.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8020"]
    environment:
      BLADE_AGENT_SERVICE_URL: http://ba-b:8020
      OAUTH_CONFIG_YAML_PATH: /app/oauth_config.yaml
    volumes:
      - ./configs.rendered/oauth-ba.yaml:/app/oauth_config.yaml:ro
      - ./workspace:/app/workspace

  ba-c:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    restart: unless-stopped
    command: ["uvicorn", "blade_agent.server.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8020"]
    environment:
      BLADE_AGENT_SERVICE_URL: http://ba-c:8020
      OAUTH_CONFIG_YAML_PATH: /app/oauth_config.yaml
    volumes:
      - ./configs.rendered/oauth-ba.yaml:/app/oauth_config.yaml:ro
      - ./workspace:/app/workspace

  ba-d:
    image: registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:mess-dev
    restart: unless-stopped
    command: ["uvicorn", "blade_agent.server.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8020"]
    environment:
      BLADE_AGENT_SERVICE_URL: http://ba-d:8020
      OAUTH_CONFIG_YAML_PATH: /app/oauth_config.yaml
    volumes:
      - ./configs.rendered/oauth-ba.yaml:/app/oauth_config.yaml:ro
      - ./workspace:/app/workspace
```

如果实例部署在多台机器上，`BLADE_AGENT_SERVICE_URL` 必须改成其他实例可以访问到的内网地址，例如：

```yaml
environment:
  BLADE_AGENT_SERVICE_URL: http://192.168.120.73:8022
```

同时 nginx upstream 也要改成对应机器地址：

```nginx
upstream blade_agent_servers {
    least_conn;
    server 192.168.120.73:8022;
    server 192.168.120.74:8022;
    server 192.168.120.75:8022;
    server 192.168.120.76:8022;
}
```

## 部署检查项

- 每个后端实例都设置了唯一且互相可达的 `BLADE_AGENT_SERVICE_URL`。
- 所有后端实例挂载同一个 `/app/workspace`，确保共享 `.sessions.db`。
- nginx 的 `/socket.io/` 配置包含 `Upgrade` 和 `Connection` 头，并设置较长的读写超时。
- nginx 代理请求使用 `proxy_set_header Host $http_host;`，避免 OAuth callback 丢失端口。
- 如果使用多机部署，共享工作区需要使用可靠的共享存储；SQLite 在网络文件系统上的锁行为需要先压测验证。
