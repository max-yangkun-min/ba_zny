# Docker Compose 部署指南

## 前置条件

- Docker Engine 20.10+
- Docker Compose v2
- 访问 GHCR (`ghcr.io`) 的网络连接
- 技能数据仓库：`git clone https://gitee.com/blade-ai/skill_registry_data.git`

## 目录结构

```
deploy/
├── docker-compose.yml
├── .env                  # 环境变量
└── skill_registry_data/  # git clone 的技能数据
    ├── bladeai/skills/
    └── default/skills/
```

## 首次启动前：渲染 Casdoor 初始化文件

Casdoor 首次建库会读取 `app.conf` 和 `init_data.json`。这两份文件里既有产品默认值，也有和部署环境相关的 URL，所以首次启动前先通过环境变量生成一份“当前环境专用”的配置。

```bash
export CASDOOR_MACHINE_IP=192.168.130.24
export CASDOOR_ENABLE_LARK_LOGIN=false

python scripts/render_casdoor_bootstrap.py
```

脚本会生成：

- `casdoor/rendered/app.conf`
- `casdoor/rendered/init_data.json`

含义：

- `CASDOOR_MACHINE_IP`：当前部署机器的对外 IP。脚本会自动推导：
  - Casdoor：`http://<IP>:9000`
  - Blade Agent：`http://<IP>:8927`
  - Skill Registry：`http://<IP>:8010`
- `CASDOOR_ENABLE_LARK_LOGIN`：是否在首次初始化时启用飞书登录，支持 `true / false`
- `lark_client_id`：可选。启用飞书登录时写入 Casdoor provider 的 `clientId`
- `lark_client_secret`：可选。启用飞书登录时写入 Casdoor provider 的 `clientSecret`

注意：

- 这一步主要面向 **首次启动 / 首次建库**
- 如果 Casdoor 已经有持久化数据库，后续只修改模板文件不会自动覆盖旧库

## docker-compose.yml

```yaml
services:
  skill-registry:
    image: ghcr.io/blade-hq/skill_registry:latest
    ports:
      - "8010:8010"
    volumes:
      - ./skill_registry_data:/app/data
    environment:
      - SKILL_REGISTRY_SKILL_PATHS=["./data/bladeai/skills","./data/default/skills"]
      - SKILL_REGISTRY_PORT=8010
      - SKILL_REGISTRY_EMBEDDING_PROVIDER=none
      - SKILL_REGISTRY_USE_POLLING=true
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:8010/api/health')"]
      interval: 10s
      retries: 3

  blade-agent:
    image: ghcr.io/blade-hq/blade-agent:latest
    ports:
      - "8927:8927"
    volumes:
      - agent-workspace:/app/workspace
      - agent-config:/app/data/frontend_config
    env_file: .env
    environment:
      - SKILL_REGISTRY_URL=http://skill-registry:8010
    depends_on:
      skill-registry:
        condition: service_healthy

volumes:
  agent-workspace:
  agent-config:
```

说明：

- `blade-agent` 会自动复用当前 `workspace` 挂载来源创建 sandbox，不需要额外配置路径变量。
- 建议继续像上面这样把 `workspace` 挂成 volume 或 bind mount，不要把它放在容器临时层里。

## 环境变量 (.env)

```bash
# ===== 必填 =====
API_KEY=sk-your-key
BASE_URL=https://openrouter.ai/api/v1
MODEL_ID=minimax/minimax-m2.5
JWT_SECRET=your-jwt-secret

# ===== 可选 =====
# SSL_VERIFY=false
# LANGFUSE_SECRET_KEY=sk-lf-xxx
# LANGFUSE_PUBLIC_KEY=pk-lf-xxx
# LANGFUSE_HOST=http://langfuse:3000
# HELICONE_API_KEY=sk-helicone-xxx
```

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `API_KEY` | LLM 提供商 API Key | 无（必填） |
| `BASE_URL` | LLM API 地址 | `https://openrouter.ai/api/v1` |
| `MODEL_ID` | 模型标识 | `minimax/minimax-m2.5` |
| `JWT_SECRET` | 前端认证密钥 | 无（必填） |
| `SSL_VERIFY` | 校验 HTTPS 证书 | `false` |

## Skill Registry 配置说明

Skill Registry 通过环境变量配置，所有变量均以 `SKILL_REGISTRY_` 为前缀。

| 变量（完整名称） | 说明 | 默认值 |
|------|------|--------|
| `SKILL_REGISTRY_SKILL_PATHS` | 技能目录路径（JSON 数组） | `["./data/skills"]` |
| `SKILL_REGISTRY_PORT` | 监听端口 | `8000` |
| `SKILL_REGISTRY_EMBEDDING_PROVIDER` | 搜索模式：`none` / `local` / `openai` | `none` |
| `SKILL_REGISTRY_OPENAI_API_KEY` | Embedding API Key（`openai` 模式） | 空 |
| `SKILL_REGISTRY_OPENAI_BASE_URL` | Embedding API 地址（`openai` 模式） | 空 |
| `SKILL_REGISTRY_OPENAI_EMBEDDING_MODEL` | Embedding 模型 | `text-embedding-3-small` |
| `SKILL_REGISTRY_BM25_WEIGHT` | BM25 权重 | `0.4` |
| `SKILL_REGISTRY_EMBEDDING_WEIGHT` | Embedding 权重 | `0.6` |
| `SKILL_REGISTRY_USE_POLLING` | 文件监听使用轮询模式 | `false` |

**搜索模式选择：**

- `none` — 纯 BM25 关键词搜索，无需额外配置，适合快速部署
- `openai` — BM25 + Embedding 混合搜索，需配置 OpenAI 兼容的 Embedding API，搜索质量更高

## 启动与验证

```bash
# 启动
docker compose up -d

# 验证 Skill Registry
curl http://localhost:8010/api/health

# 验证 Blade Agent（返回前端页面即表示服务正常）
curl -s -o /dev/null -w "%{http_code}" http://localhost:8927/
```

## 更新技能数据

```bash
cd skill_registry_data
git pull
# compose 中已启用 USE_POLLING，文件变化会自动触发索引更新，无需重启
```
