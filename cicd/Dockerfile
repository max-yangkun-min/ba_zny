ARG NODE_IMAGE=node:24-alpine
ARG PYTHON_IMAGE=python:3.12-slim
ARG DOCKER_CLI_IMAGE=docker:27-cli
ARG GOLANG_IMAGE=golang:1.22-alpine

FROM ${NODE_IMAGE} AS web-build

# 多架构构建时 amd64/arm64 并行执行，缓存挂载 id 按架构区分，避免抢同一把锁
ARG TARGETARCH
ARG NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
ARG VITE_APP_VERSION=
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV NPM_CONFIG_REGISTRY=${NPM_CONFIG_REGISTRY}
ENV VITE_APP_VERSION=${VITE_APP_VERSION}
ENV NODE_OPTIONS=--max-old-space-size=6144

WORKDIR /app/web

# Corepack builds an incompatible pnpm tarball URL for Nexus npm proxy
# (/<name>-<version>/-/<name>-<version>.tgz). Install pnpm through npm so
# the configured registry resolves the package metadata and tarball URL.
RUN npm install -g pnpm@10.33.0 --registry="${NPM_CONFIG_REGISTRY}"

COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
COPY web/apps/web/package.json apps/web/package.json
COPY web/packages/agent-kit/package.json packages/agent-kit/package.json
COPY web/packages/collab-editor/package.json packages/collab-editor/package.json
COPY web/scripts/install-git-hooks.cjs scripts/install-git-hooks.cjs

RUN --mount=type=cache,id=blade-agent-pnpm-store-${TARGETARCH},target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile

COPY web ./

RUN --mount=type=cache,id=blade-agent-pnpm-store-${TARGETARCH},target=/pnpm/store,sharing=locked \
    pnpm build


FROM ${GOLANG_IMAGE} AS blade-cli-build

ARG TARGETARCH
ENV CGO_ENABLED=0
WORKDIR /app/cli
COPY cli/go.mod cli/go.sum ./
RUN go mod download
COPY cli ./
RUN GOOS=linux GOARCH="${TARGETARCH}" \
    go build -trimpath -ldflags "-s -w" -o "/out/blade" .


FROM ${PYTHON_IMAGE} AS python-build

ARG TARGETARCH
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG UV_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG PYTHON_INDEX_TRUSTED_HOST=
ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_LOCK_TIMEOUT=1200 \
    UV_INDEX_URL=${UV_INDEX_URL} \
    UV_INSECURE_HOST=${PYTHON_INDEX_TRUSTED_HOST} \
    PIP_INDEX_URL=${UV_INDEX_URL} \
    PIP_TRUSTED_HOST=${PYTHON_INDEX_TRUSTED_HOST}

WORKDIR /app

RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
        curl git pandoc \
        g++ libgeos-dev libproj-dev && \
    rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir uv==0.11.11

COPY pyproject.toml uv.lock ./
COPY core/pyproject.toml core/pyproject.toml
COPY host/pyproject.toml host/pyproject.toml
COPY server/pyproject.toml server/pyproject.toml

RUN --mount=type=cache,id=blade-agent-uv-cache-${TARGETARCH},target=/root/.cache/uv,sharing=locked \
    uv sync --frozen --no-dev --no-install-workspace

COPY coding_templates ./coding_templates
COPY core ./core
COPY host ./host
COPY server ./server
# license 开发旁路模块绝不进镜像（spec 260707-license-fail-close §5A.3）：COPY 后立即
# 剔除，终态另有 import 断言兜底。
RUN rm -f server/src/blade_agent/services/dev_license_unlock.py

RUN --mount=type=cache,id=blade-agent-uv-cache-${TARGETARCH},target=/root/.cache/uv,sharing=locked \
    uv sync --frozen --no-dev

# 预热 tokenizer 资源：构建期下载并固化到镜像，避免运行时首次请求再联网下载。
# 当前固定覆盖 4 个模型目录：qwen3.5 / glm4.5 / glm5 / minimax-m2
RUN --mount=type=cache,id=blade-agent-uv-cache-${TARGETARCH},target=/root/.cache/uv,sharing=locked \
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


FROM ${PYTHON_IMAGE} AS third-party-build

ARG TARGETARCH
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG UV_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG PYTHON_INDEX_TRUSTED_HOST=
ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LOCK_TIMEOUT=1200 \
    UV_INDEX_URL=${UV_INDEX_URL} \
    UV_INSECURE_HOST=${PYTHON_INDEX_TRUSTED_HOST} \
    PIP_INDEX_URL=${UV_INDEX_URL} \
    PIP_TRUSTED_HOST=${PYTHON_INDEX_TRUSTED_HOST}

WORKDIR /third-party

RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
        g++ libgeos-dev libproj-dev && \
    rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir uv==0.11.11

COPY cicd/third-party/pyproject.toml ./

# 逐包安装：单个包失败（如无 ARM wheel 且编译失败）只跳过，不阻塞整体
RUN --mount=type=cache,id=blade-agent-uv-cache-${TARGETARCH},target=/root/.cache/uv,sharing=locked \
    uv venv /third-party/.venv && \
    python -c "\
import tomllib, pathlib; \
deps = tomllib.loads(pathlib.Path('pyproject.toml').read_text())['project']['dependencies']; \
pathlib.Path('packages.txt').write_text('\n'.join(deps))" && \
    while IFS= read -r pkg; do \
        uv pip install --python /third-party/.venv/bin/python "$pkg" \
            || echo "WARN: skipped $pkg"; \
    done < packages.txt


FROM ${DOCKER_CLI_IMAGE} AS docker-cli

FROM ${PYTHON_IMAGE} AS runtime

ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG BLADE_AGENT_VERSION=""
ENV BLADE_AGENT_VERSION=${BLADE_AGENT_VERSION} \
    PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    BLADE_AGENT_HOST=0.0.0.0 \
    BLADE_AGENT_PORT=8020 \
    FRONTEND_DIST_DIR=/app/web/apps/web/dist \
    FRONTEND_CONFIG_DIR=/app/data/frontend_config \
    WORKSPACE_PATH=/app/workspace \
    SKILLS_PATH=/app/agent_env/skills \
    THIRD_PARTY_VENV=/app/third-party/.venv \
    OAUTH_CONFIG_YAML_DEFAULT_PATH=/app/oauth_config.yaml \
    BLADE_OAUTH_URL="" \
    BLADE_AGENT_LICENSE_SERVICE_TOKEN=""

WORKDIR /app

RUN sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources && \
    sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && \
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
COPY --from=blade-cli-build /out/ /app/cli/dist/
COPY --from=web-build /app/web/apps/web/dist /app/web/apps/web/dist
COPY --from=third-party-build /third-party/.venv /app/third-party/.venv
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

# 将 third-party venv 的 site-packages 链入主 venv，使 skill 依赖（sympy 等）全局可用
RUN MAIN_SP=$(.venv/bin/python -c "import site; print(site.getsitepackages()[0])") && \
    TP_SP=$(find /app/third-party/.venv/lib -maxdepth 1 -name "python*" | head -1)/site-packages && \
    echo "$TP_SP" > "$MAIN_SP/third-party.pth"

RUN mkdir -p /app/data/frontend_config /app/workspace /app/agent_env/skills

# 终态自校验（§5A.3）：先 sanity import 证明断言环境可用，再断言 license 开发旁路
# 模块既无源文件也不可导入（剔除回归=构建失败）。
RUN /app/.venv/bin/python -c "import blade_agent.services.license_client" && \
    test ! -e /app/server/src/blade_agent/services/dev_license_unlock.py && \
    ! /app/.venv/bin/python -c "import blade_agent.services.dev_license_unlock" 2>/dev/null

# 镜像内置兜底 oauth yaml(mock 模式 + 静态登录页)。运维要换真 Casdoor:
#   bind mount /app/oauth_config.yaml + 设 OAUTH_CONFIG_YAML_PATH 显式覆盖
COPY configs/oauth_config.mock.yaml /app/oauth_config.yaml

VOLUME ["/app/data/frontend_config"]

EXPOSE 8020

CMD ["blade-agent"]
