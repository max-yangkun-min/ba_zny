# 离线部署指南

## 简介

本文说明 Blade Agent 在隔离网络或客户内网中的部署方式。离线部署不再从宿主机本地技能源目录加载或同步技能；可以使用随发行版提供的内置技能和已有会话的技能快照。需要分发自定义技能时，应在内网部署可达的 Blade Hub。

这里的“离线”指不依赖公网服务。LLM、非 mock 模式的 OAuth 服务和可选的 Blade Hub 仍须在部署网络内可达；不支持未配置 Casdoor 时自动降级为本地用户名密码登录。

## 前置要求

- Python 3.12+、UV、Go 1.23+ 和 make（启动脚本用于构建内置 CLI）
- 可达的 LLM 服务
- 非 mock 部署需要可达的 Casdoor 服务与 OAuth 配置
- 本地启动 Web 前端需要 Node.js 20+ 和 pnpm 10.33.0

## `.env` 最小配置

先复制配置模板：

```bash
cp .env.example .env
```

按部署网络填写服务地址：

```bash
# LLM：填写内网可达的服务与模型
API_KEY=your-key
BASE_URL=http://llm.internal/v1
MODEL_ID=your-model

# Blade Hub：留空即不启用；自定义技能分发需要配置内网 Hub
BLADE_SERVICE_HUB_URL=

# Server Auth：先复制模板并填写当前部署的 OAuth 配置
# cp configs/oauth_config.example.yaml configs/oauth_config.yaml
# 非默认配置路径可指定：
# OAUTH_CONFIG_YAML_PATH=/srv/blade-agent/configs/oauth_config.yaml
BLADE_SERVICE_OAUTH_URL=http://127.0.0.1:19000
BLADE_AUTH_SESSION_SECRET=please-change-this-to-a-random-secret
```

- `BLADE_SERVICE_HUB_URL` 留空后，系统不会访问 Blade Hub HTTP 接口，相关入口明确显示未配置。内置技能和已有会话快照仍可读取。
- `configs/oauth_config.yaml` 是非 mock 部署的必填配置；生产通过 bind-mount 把 YAML 挂到 `OAUTH_CONFIG_YAML_PATH` 指向的路径。
- 生产还必须把公开端点表挂载到 `/etc/blade/endpoints.json`；没有公开服务也要提供 `{"services": {}}`，缺失时 BA 拒绝启动。

## 旧本地技能源配置迁移

`BLADE_SKILL_PATHS` 本地目录注入、多源挂载和会话 `resync` 已退役：

1. 从 `.env`、启动环境和部署配置中删除 `BLADE_SKILL_PATHS`，或设为空值。未设置和空值不会阻止启动；任何非空值都会返回明确的配置错误。
2. 移除旧 `SKILLS_PATH` 和 `BLADE_SKILL_DOWNLOAD_CACHE` 配置，不再通过这些变量提供本地源或下载缓存。
3. 需要继续分发的自定义技能应迁移到 Blade Hub。隔离网络中可部署内网 Hub，并配置 `BLADE_SERVICE_HUB_URL`。

升级不会删除原本的技能源目录、会话历史或已有会话技能快照。已有快照继续可读；修改原本的本地源目录不会改变当前或新建会话。Web 同步按钮、`/skills resync` 和对应 API 不再可用。内置技能、正常的 Hub 获取及会话技能加载继续保留。

## 启动步骤

### 1. 安装依赖

```bash
uv sync
```

隔离网络中的依赖包与运行镜像需要预先准备，或从内网镜像源获取。

### 2. 启动后端

使用启动脚本启动 Go 网关和 Python 兜底：

```bash
./start_server.sh
```

不要使用 `--reload` 启动后端。后端运行时会写入 `workspace/` 会话文件；reload 监听到这些文件变化会重启进程并断开 WebSocket。

### 3. 启动 Web 前端

```bash
cd web
pnpm install --frozen-lockfile
pnpm dev
```

前端默认地址为 `http://localhost:5927`，会把 `/api` 和 `/socket.io` 代理到 `http://localhost:8020`。

## 登录与验证

1. 打开 `http://localhost:5927`，通过部署中配置的统一登录服务登录
2. 发送一条消息，确认 LLM 服务可用
3. 确认内置技能或已有会话快照可用；配置内网 Hub 时另行验证技能获取

## 运维边界

- 没有配置可达 Hub 时，远程技能搜索、上传、下载和资源拉取不可用
- 本地技能源目录不再是预装或更新技能的入口
- 会话快照是会话自身的技能内容，不会通过旧目录同步机制覆盖
- 需要统一分发、检索或内容治理时，使用可达的 Blade Hub；隔离网络不要求 Hub 必须位于公网
