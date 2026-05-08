# syntax=docker/dockerfile:1.7

FROM node:24-alpine AS web-build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

WORKDIR /app/web

RUN corepack enable

COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
COPY web/apps/web/package.json apps/web/package.json
COPY web/packages/core/package.json packages/core/package.json
COPY web/packages/collab-editor/package.json packages/collab-editor/package.json
COPY web/scripts/install-git-hooks.cjs scripts/install-git-hooks.cjs

RUN --mount=type=cache,id=blade-agent-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

COPY web ./

RUN --mount=type=cache,id=blade-agent-pnpm-store,target=/pnpm/store \
    pnpm build


FROM python:3.12-slim AS python-build

ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        curl git pandoc \
        g++ libgeos-dev libproj-dev && \
    rm -rf /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:0.11.11 /uv /uvx /usr/local/bin/

COPY pyproject.toml uv.lock ./
COPY core/pyproject.toml core/pyproject.toml
COPY host/pyproject.toml host/pyproject.toml
COPY server/pyproject.toml server/pyproject.toml
COPY tui/pyproject.toml tui/pyproject.toml

RUN --mount=type=cache,id=blade-agent-uv-cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-workspace

COPY coding_templates ./coding_templates
COPY core ./core
COPY host ./host
COPY server ./server
COPY tui ./tui

RUN --mount=type=cache,id=blade-agent-uv-cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev

# 预热 tokenizer 资源：构建期下载并固化到镜像，避免运行时首次请求再联网下载。
# 当前固定覆盖 4 个模型目录：qwen3.5 / glm4.5 / glm5 / minimax-m2
RUN --mount=type=cache,id=blade-agent-uv-cache,target=/root/.cache/uv \
    .venv/bin/python - <<'PY'
from blade_agent.host.tokenize.client import TokenizerClient, TokenizerClientConfig

models = ("qwen3.5", "glm4.5", "glm5", "minimax-m2")
for model in models:
    client = TokenizerClient(TokenizerClientConfig(model=model))
    print(f"tokenizer ready: model={model} resolved_dir={client.model_dir}")
PY


# ── 可选加密阶段：PyArmor 混淆 core + host ──
FROM python-build AS python-final

ARG ENCRYPT=false

RUN if [ "$ENCRYPT" = "true" ]; then \
    pip install pyarmor-cli -q && \
    SITE_PKG=$(.venv/bin/python -c "import site; print(site.getsitepackages()[0])") && \
    pyarmor gen -r --exclude '**/langchain_runner.py' core/src/blade_agent/core host/src/blade_agent/host && \
    cp -rf dist/core/* core/src/blade_agent/core/ && \
    cp -rf dist/host/* host/src/blade_agent/host/ && \
    cp -r dist/pyarmor_runtime_*/ "${SITE_PKG}/" && \
    rm -rf dist && pip uninstall -y pyarmor-cli pyarmor.cli.core; \
    fi


FROM python:3.12-slim AS third-party-build

ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1

WORKDIR /third-party

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        g++ libgeos-dev libproj-dev && \
    rm -rf /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:0.11.11 /uv /uvx /usr/local/bin/

COPY cicd/third-party/pyproject.toml ./

# 逐包安装：单个包失败（如无 ARM wheel 且编译失败）只跳过，不阻塞整体
RUN --mount=type=cache,id=blade-agent-uv-cache,target=/root/.cache/uv \
    uv venv /third-party/.venv && \
    python -c "\
import tomllib, pathlib; \
deps = tomllib.loads(pathlib.Path('pyproject.toml').read_text())['project']['dependencies']; \
pathlib.Path('packages.txt').write_text('\n'.join(deps))" && \
    while IFS= read -r pkg; do \
        uv pip install --python /third-party/.venv/bin/python "$pkg" \
            || echo "WARN: skipped $pkg"; \
    done < packages.txt


FROM python:3.12-slim AS runtime

ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    BLADE_AGENT_HOST=0.0.0.0 \
    BLADE_AGENT_PORT=8020 \
    FRONTEND_DIST_DIR=/app/web/apps/web/dist \
    FRONTEND_CONFIG_DIR=/app/data/frontend_config \
    WORKSPACE_PATH=/app/workspace \
    SKILLS_PATH=/app/agent_env/skills \
    THIRD_PARTY_VENV=/app/third-party/.venv \
    OAUTH_CONFIG_YAML_DEFAULT_PATH=/app/oauth_config.yaml

WORKDIR /app

RUN sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    echo "ttf-mscorefonts-installer msttcorefonts/accepted-mscorefonts-eula select true" \
        | debconf-set-selections && \
    apt-get install -y --no-install-recommends \
        curl git pandoc \
        libgeos-dev libproj-dev \
        # .doc 文件文本提取
        antiword \
        # 数据源 CLI 客户端
        default-mysql-client \
        postgresql-client \
        redis-tools \
        sshpass \
        # 字体（中文 + 西文）
        fonts-wqy-microhei \
        fonts-wqy-zenhei \
        fonts-dejavu \
        ttf-mscorefonts-installer \
    && rm -rf /var/lib/apt/lists/*

COPY --from=python-final /app /app
COPY --from=web-build /app/web/apps/web/dist /app/web/apps/web/dist
COPY --from=third-party-build /third-party/.venv /app/third-party/.venv
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:27-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

# 将 third-party venv 的 site-packages 链入主 venv，使 skill 依赖（sympy 等）全局可用
RUN MAIN_SP=$(.venv/bin/python -c "import site; print(site.getsitepackages()[0])") && \
    TP_SP=$(find /app/third-party/.venv/lib -maxdepth 1 -name "python*" | head -1)/site-packages && \
    echo "$TP_SP" > "$MAIN_SP/third-party.pth"

RUN mkdir -p /app/data/frontend_config /app/workspace /app/agent_env/skills

# 镜像内置兜底 oauth yaml(mock 模式 + 静态登录页)。运维要换真 Casdoor:
#   bind mount /app/oauth_config.yaml + 设 OAUTH_CONFIG_YAML_PATH 显式覆盖
COPY configs/oauth_config.mock.yaml /app/oauth_config.yaml

VOLUME ["/app/data/frontend_config"]

EXPOSE 8020

CMD ["blade-agent"]
