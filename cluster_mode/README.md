# Blade Agent 集群模式

`cluster_mode` 把 192.168.120.73 上 box-stack 已验证的部署形态收进 `blade-agent` 仓库。
正式 `cicd/Dockerfile` 会把 nginx、gateway 代码和本目录一起打进同一个 `blade-agent` 镜像。
镜像默认启动 nginx + 单 uvicorn；cluster compose 通过显式 `command` 覆盖默认入口，
分别运行 nginx、gateway 或 ba 实例。入口会原样 `exec` 显式命令，不额外启动默认双进程。

## 目录内容

- `nginx/ba-nginx.conf`：前端静态资源 + `/api`、`/socket.io` 反向代理配置；`/config.json` 直接读取 `/etc/blade/endpoints.json`。代理必须使用 `proxy_set_header Host $http_host;`，这样 `:8020` 这类外部端口会保留下来，OAuth callback 才不会丢端口。
- `blade_agent_gateway/`：gateway server 代码。镜像里通过 `PYTHONPATH=/app/cluster_mode` 导入 `blade_agent_gateway.app:create_app`。
- `examples/docker-compose.cluster.yaml`：最小化示例，展示同一份镜像如何分别跑 nginx、gateway 和 ba 实例。

## 构建镜像

不需要为 cluster 模式单独构建特殊镜像，按普通 ba 镜像流程构建即可。
`cicd/Dockerfile` 已经会把 `cluster_mode`、nginx 和 gateway server 一起带进镜像。

示例：

```bash
./local_build_image.sh
```

或使用项目现有 CI/CD 发布流程构建 `blade-agent` 镜像。

## Upstreams 配置

gateway 通过 `BLADE_AGENT_UPSTREAMS_CONFIG` 读取用户分片目标。示例文件在：

```text
configs/upstreams.json.example
```

默认内容：

```json
{
  "ba-a": "http://127.0.0.1:8022",
  "ba-b": "http://127.0.0.1:8023",
  "ba-c": "http://127.0.0.1:8024",
  "ba-d": "http://127.0.0.1:8025"
}
```

部署时复制一份并按实际端口或机器地址修改：

```bash
cp configs/upstreams.json.example configs/upstreams.json
```

然后给 gateway 容器配置：

```yaml
environment:
  BLADE_AGENT_UPSTREAMS_CONFIG: /app/configs/upstreams.json
volumes:
  - ./configs/upstreams.json:/app/configs/upstreams.json:ro
```

如果 ba 实例不在同一台机器，把地址改成实际内网地址即可，例如：

```json
{
  "ba-a": "http://192.168.120.73:8022",
  "ba-b": "http://192.168.120.74:8022"
}
```

## Gateway 必要配置

Gateway 容器至少需要：

```yaml
environment:
  BLADE_AGENT_HEALTHCHECK_URL: http://127.0.0.1:8021/health
  BLADE_SERVICE_OAUTH_URL: http://bo:8080
  OAUTH_CONFIG_YAML_PATH: /app/oauth_config.yaml
  BLADE_AGENT_UPSTREAMS_CONFIG: /app/configs/upstreams.json
  BLADE_AGENT_GATEWAY_DB: /app/data/gateway.db
volumes:
  - ./configs/oauth-ba.yaml:/app/oauth_config.yaml:ro
  - ./configs/upstreams.json:/app/configs/upstreams.json:ro
  - ./gateway-data:/app/data
```

nginx 容器显式监听 80，因此还需设置
`BLADE_AGENT_HEALTHCHECK_URL=http://127.0.0.1:80/api/health`。不要让健康检查按
8020/8021 依次尝试：host network 下会命中同机其他角色，把当前容器故障误报为健康。

Gateway 和每个 BA 实例都必须配置同一个 `BLADE_SERVICE_OAUTH_URL`；OAuth YAML
不再保存内部地址。`endpoints.json` 也必须以只读方式同时挂载到 nginx 和每个 BA
实例：nginx 直接向浏览器暴露它，BA 后端读取同一份文件处理需要生成公开地址的功能。

```yaml
volumes:
  - ./configs/endpoints.json:/etc/blade/endpoints.json:ro
```

可选调优项一般不用配置，gateway 会使用默认值。只有需要调整认证缓存或 CORS 时再加，例如：

```yaml
environment:
  BLADE_AGENT_GATEWAY_AUTH_FRESH_TTL_SECONDS: "60"
  BLADE_AGENT_GATEWAY_AUTH_STALE_TTL_SECONDS: "180"
  BLADE_AGENT_GATEWAY_AUTH_CACHE_MAX_ENTRIES: "65536"
  BLADE_AGENT_GATEWAY_CORS_ALLOW_ORIGIN_REGEX: .*
```


常见端口约定：

- nginx 对外：`8020:80`
- gateway：`8021`
- ba 实例：`8022..8025`

## Nginx 注意点

`nginx/ba-nginx.conf` 里不要把 Host 写成 `$host`，必须用：

```nginx
proxy_set_header Host $http_host;
```

`$host` 会丢掉外部端口，导致 OAuth `redirect_uri` 变成 `http://IP/api/auth/...`；`$http_host` 会保留浏览器原始 Host，例如 `192.168.120.73:8020`。
