ARG NODE_IMAGE=node:24-alpine
ARG PYTHON_IMAGE=python:3.12-slim
ARG DOCKER_CLI_IMAGE=docker:27-cli
ARG GOLANG_IMAGE=golang:1.24-alpine
ARG BASE_IMAGE=ghcr.io/blade-hq/blade-agent-base:1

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
COPY web/packages/agent-client/package.json packages/agent-client/package.json
COPY web/packages/agent-react/package.json packages/agent-react/package.json
COPY web/packages/agent-vue/package.json packages/agent-vue/package.json
COPY web/packages/app-preview/package.json packages/app-preview/package.json
COPY web/packages/collab-editor/package.json packages/collab-editor/package.json
COPY web/packages/ui/package.json packages/ui/package.json
# 手机壳工程不参与镜像构建，但 --frozen-lockfile 要求 workspace 内每个包的
# manifest 都在场，否则 lockfile 对不上。原生工程目录由 .dockerignore 排除。
COPY web/apps/mobile/package.json apps/mobile/package.json
COPY web/e2e-sdk/package.json e2e-sdk/package.json
COPY web/scripts/install-git-hooks.cjs scripts/install-git-hooks.cjs
COPY scripts/prepare-sdk-publish.mjs /app/scripts/prepare-sdk-publish.mjs
COPY scripts/build-sdk-static-packages.mjs /app/scripts/build-sdk-static-packages.mjs

RUN --mount=type=cache,id=blade-agent-pnpm-store-${TARGETARCH},target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile

COPY web ./

RUN --mount=type=cache,id=blade-agent-pnpm-store-${TARGETARCH},target=/pnpm/store,sharing=locked \
    pnpm --filter @blade-hq/agent-client build && \
    pnpm --filter @blade-hq/agent-react build && \
    pnpm --filter @blade-hq/agent-vue build && \
    pnpm --filter @blade-hq/app-preview build && \
    PACKAGE_VERSION="$(node -p "require('./packages/app-preview/package.json').version")" \
      node ../scripts/build-sdk-static-packages.mjs && \
    pnpm build


FROM ${GOLANG_IMAGE} AS blade-cli-build

ARG TARGETARCH
ARG BLADE_AGENT_VERSION=dev
ENV CGO_ENABLED=0
WORKDIR /app/builtin/clis/blade-cli
COPY builtin/clis/blade-cli/go.mod builtin/clis/blade-cli/go.sum ./
RUN go mod download
COPY builtin/clis/blade-cli ./
ARG BLADE_AGENT_COMMIT=""
RUN CLI_LDFLAGS="-s -w -X github.com/so2liu/blade-agent/cli/internal/cmd.Version=${BLADE_AGENT_VERSION} -X github.com/so2liu/blade-agent/cli/internal/daemon.Version=${BLADE_AGENT_VERSION} -X github.com/so2liu/blade-agent/cli/internal/cmd.Commit=${BLADE_AGENT_COMMIT} -X github.com/so2liu/blade-agent/cli/internal/daemon.Commit=${BLADE_AGENT_COMMIT}" && \
    GOOS=linux GOARCH="${TARGETARCH}" \
    go build -trimpath -ldflags "${CLI_LDFLAGS}" -o "/out/blade" . && \
    mkdir -p /out/linux-amd64 /out/linux-arm64 \
             /out/darwin-amd64 /out/darwin-arm64 \
             /out/windows-amd64 /out/windows-arm64 && \
    GOOS=linux  GOARCH=amd64 go build -trimpath -ldflags "${CLI_LDFLAGS}" -o /out/linux-amd64/blade . && \
    GOOS=linux  GOARCH=arm64 go build -trimpath -ldflags "${CLI_LDFLAGS}" -o /out/linux-arm64/blade . && \
    GOOS=darwin GOARCH=amd64 go build -trimpath -ldflags "${CLI_LDFLAGS}" -o /out/darwin-amd64/blade . && \
    GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags "${CLI_LDFLAGS}" -o /out/darwin-arm64/blade . && \
    GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "${CLI_LDFLAGS}" -o /out/windows-amd64/blade.exe . && \
    GOOS=windows GOARCH=arm64 go build -trimpath -ldflags "${CLI_LDFLAGS}" -o /out/windows-arm64/blade.exe .

FROM ${GOLANG_IMAGE} AS ba-build
RUN apk add --no-cache git openssh-client
COPY cicd/github-known-hosts /etc/ssh/ssh_known_hosts
RUN git config --global url."ssh://git@github.com/blade-hq/blade-oauth".insteadOf https://github.com/blade-hq/blade-oauth
ENV GOPRIVATE=github.com/blade-hq/blade-oauth
ENV GIT_SSH_COMMAND="ssh -i /run/secrets/blade_oauth_ssh_key -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/ssh/ssh_known_hosts"
ARG BLADE_AGENT_VERSION=dev
WORKDIR /app/ba
COPY ba/go.mod ./
COPY ba ./
# Keep private repository source out of exported intermediate build layers.
RUN --mount=type=secret,id=blade_oauth_ssh_key \
    test "$(GOFLAGS= go list -f '{{join .GoFiles " "}}' ./internal/license | grep -o dev_disabled.go)" = dev_disabled.go && \
    GOFLAGS= CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${BLADE_AGENT_VERSION}" -o /out/ba ./cmd/ba && \
    go clean -modcache -cache


# browserd：沙盒浏览器镜像服务（后端创建沙盒时注入，见 host/sandbox/_docker_browserd.py）。
# 运行镜像无 Go，缺了这层产物 default_browserd_binary_path 解析不到 → 浏览器功能静默失效。
FROM ${GOLANG_IMAGE} AS browserd-build

ARG TARGETARCH
ENV CGO_ENABLED=0
WORKDIR /app/browserd
COPY browserd/go.mod browserd/go.sum ./
RUN go mod download
COPY browserd ./
RUN GOOS=linux GOARCH="${TARGETARCH}" \
    go build -trimpath -ldflags "-s -w" -o "/out/blade-browserd" .


# appmirrord：通用 GUI 应用镜像服务（后端创建沙盒时注入，见
# host/sandbox/_docker_appmirrord.py）。运行镜像无 Go，缺了这层产物
# default_appmirrord_binary_path 解析不到 → computer/电脑镜像功能静默失效，
# 跟上面 browserd 是同一个坑，同一套修法。computer 是沙盒 PATH 里给 agent
# 直接调用的 CLI，appmirrord 自身是后台常驻服务，两个产物都要出。
FROM ${GOLANG_IMAGE} AS appmirrord-build

ARG TARGETARCH
ENV CGO_ENABLED=0
WORKDIR /app/appmirrord
COPY appmirrord/go.mod appmirrord/go.sum ./
RUN go mod download
COPY appmirrord ./
RUN GOOS=linux GOARCH="${TARGETARCH}" \
    go build -trimpath -ldflags "-s -w" -o "/out/blade-appmirrord" . && \
    GOOS=linux GOARCH="${TARGETARCH}" \
    go build -trimpath -ldflags "-s -w" -o "/out/computer" ./cmd/computer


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
        curl git pandoc g++ && \
    rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir uv==0.11.11

COPY pyproject.toml uv.lock ./
COPY core/pyproject.toml core/pyproject.toml
COPY host/pyproject.toml host/pyproject.toml
COPY server/pyproject.toml server/pyproject.toml

RUN --mount=type=cache,id=blade-agent-uv-cache-${TARGETARCH},target=/root/.cache/uv,sharing=locked \
    uv sync --frozen --no-dev --no-install-workspace

COPY builtin ./builtin
# blade-cli 的 Go 源码不进运行时：一是没必要把源码发出去（在最终阶段 rm 只是藏进后
# 一层，前一层的 blob 里还在，docker save 就能捞出来），二是它留在 dist 旁边会让
# default_blade_cli_binary_path 的陈旧判定误判成"要重编"，而运行时镜像没有 Go，
# 编不出来就返回 None，沙盒直接拿不到 blade。编译在 blade-cli-build 阶段单独做，
# 它从构建上下文另拷一份源码，不受这里影响。
RUN rm -rf builtin/clis/blade-cli
COPY core ./core
COPY host ./host
COPY server ./server
COPY docs/specs/260901-operations-analytics/analyst-prompt.txt ./docs/specs/260901-operations-analytics/analyst-prompt.txt
COPY scripts/build_native_extensions.py ./scripts/build_native_extensions.py
# license 开发旁路模块绝不进镜像（spec 260707-license-fail-close §5A.3）：COPY 后立即
# 剔除，终态另有 import 断言兜底。
RUN rm -f server/src/blade_agent/services/dev_license_unlock.py

RUN --mount=type=cache,id=blade-agent-uv-cache-${TARGETARCH},target=/root/.cache/uv,sharing=locked \
    uv sync --frozen --no-dev

# 预热 tokenizer 资源：构建期下载并固化到镜像，避免运行时首次请求再联网下载。
# 当前固定覆盖五个模型目录，且把已校验资产复制进最终会被 COPY 的源码层。
RUN --mount=type=cache,id=blade-agent-uv-cache-${TARGETARCH},target=/root/.cache/uv,sharing=locked \
    .venv/bin/python - <<'PY'
from blade_agent.host.tokenize.client import TokenizerClient, TokenizerClientConfig

models = ("qwen3.5", "glm4.5", "glm5", "minimax-m2", "deepseek-v4")
for model in models:
    client = TokenizerClient(TokenizerClientConfig(model=model, download_missing=True))
    print(f"tokenizer ready: model={model} resolved_dir={client.model_dir}")
PY
RUN for model in qwen3.5 glm4.5 glm5 minimax-m2 deepseek-v4; do \
      mkdir -p "/app/host/src/blade_agent/host/tokenize/data/$model" && \
      cp "/root/.cache/blade-agent/tokenizers/$model/tokenizer.json" \
        "/app/host/src/blade_agent/host/tokenize/data/$model/tokenizer.json"; \
    done && \
    PYTHONDONTWRITEBYTECODE=1 .venv/bin/python - <<'PY'
from blade_agent.host.tokenize.client import TokenizerClient, TokenizerClientConfig

for model in ("qwen3.5", "glm4.5", "glm5", "minimax-m2", "deepseek-v4"):
    TokenizerClient(TokenizerClientConfig(model=model, download_missing=False))
PY


# ── 可选源码保护阶段：把 core + host + server 编译为目标架构 CPython 扩展 ──
FROM python-build AS python-final

ARG ENCRYPT=false

RUN if [ "$ENCRYPT" = "true" ]; then \
    uv tool run \
      --python /usr/local/bin/python \
      --from cython==3.2.9 \
      --with setuptools==80.9.0 \
      python scripts/build_native_extensions.py; \
    fi && \
    rm -f scripts/build_native_extensions.py


FROM ${DOCKER_CLI_IMAGE} AS docker-cli

FROM ${BASE_IMAGE} AS runtime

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
    OAUTH_CONFIG_YAML_DEFAULT_PATH=/app/oauth_config.yaml \
    BLADE_SERVICE_OAUTH_URL="" \
    BLADE_AGENT_LICENSE_SERVICE_TOKEN="" \
    BLADE_AGENT_CLUSTER_NGINX_CONFIG=/app/cluster_mode/nginx/ba-nginx.conf \
    BLADE_AGENT_MESS_NGINX_CONFIG=/app/mess_mode/nginx/ba-nginx.conf \
    PYTHONPATH="/app/cluster_mode:${PYTHONPATH}"

WORKDIR /app


COPY --from=python-final /app /app
COPY --from=blade-cli-build /out/ /app/builtin/clis/blade-cli/dist/
COPY --from=ba-build /out/ba /usr/local/bin/ba
# 沙盒浏览器两件套：browserd（镜像服务）+ chrome CLI（LLM 操作通道，Python 单文件）。
# 路径须能被 _docker_helpers 的父目录遍历解析到
# （/app/browserd/dist、/app/builtin/clis/chrome-cli）。
COPY --from=browserd-build /out/ /app/browserd/dist/
# 通用 GUI 应用镜像两件套：appmirrord（镜像服务）+ computer（沙盒 PATH 里的 CLI）。
# 路径须能被 _docker_helpers 的父目录遍历解析到（/app/appmirrord/dist）。
COPY --from=appmirrord-build /out/ /app/appmirrord/dist/
COPY builtin/clis/chrome-cli/chrome /app/builtin/clis/chrome-cli/chrome
COPY --from=web-build /app/web/apps/web/dist /app/web/apps/web/dist
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY cluster_mode /app/cluster_mode
COPY mess_mode /app/mess_mode
COPY --chmod=755 docker/runtime/entrypoint.sh /app/docker/runtime/entrypoint.sh
COPY --chmod=755 docker/runtime/healthcheck.sh /app/docker/runtime/healthcheck.sh
COPY docker/runtime/nginx.conf.template /app/docker/runtime/nginx.conf.template
COPY docker/runtime/blade-agent-proxy.conf /etc/nginx/blade-agent-proxy.conf
COPY docker/runtime/blade-agent-go-routes.conf /etc/nginx/blade-agent-go-routes.conf
COPY docker/runtime/blade-agent-go-route-maps.conf /etc/nginx/blade-agent-go-route-maps.conf

RUN apt-get update && \
    apt-get install -y --no-install-recommends nginx gettext-base && \
    rm -rf /var/lib/apt/lists/* && \
    rm -f /etc/nginx/sites-enabled/default /etc/nginx/conf.d/default.conf && \
    mkdir -p /app/data/frontend_config /app/workspace /app/agent_env/skills

# 终态自校验（§5A.3）：先 sanity import 证明断言环境可用，再断言 license 开发旁路
# 模块既无源文件也不可导入（剔除回归=构建失败）。
RUN /app/.venv/bin/python -c "import blade_agent.services.license_client" && \
    test ! -e /app/server/src/blade_agent/services/dev_license_unlock.py && \
    ! /app/.venv/bin/python -c "import blade_agent.services.dev_license_unlock" 2>/dev/null

# 最终 runtime 层断言五类 tokenizer 资产仍在，且离线初始化成功。
RUN PYTHONDONTWRITEBYTECODE=1 /app/.venv/bin/python - <<'PY'
from pathlib import Path
from blade_agent.host.tokenize.client import TokenizerClient, TokenizerClientConfig

root = Path("/app/host/src/blade_agent/host/tokenize/data")
for model in ("qwen3.5", "glm4.5", "glm5", "minimax-m2", "deepseek-v4"):
    path = root / model / "tokenizer.json"
    assert path.is_file(), model
    TokenizerClient._validate_tokenizer_file(
        path, TokenizerClient._EXPECTED_TOKENIZER_SHA256[model]
    )
    TokenizerClient(TokenizerClientConfig(model=model, download_missing=False))
PY

# 镜像内置兜底 oauth yaml(mock 模式 + 静态登录页)。运维要换真 Casdoor:
#   bind mount /app/oauth_config.yaml + 设 OAUTH_CONFIG_YAML_PATH 显式覆盖
COPY configs/oauth_config.mock.yaml /app/oauth_config.yaml

VOLUME ["/app/data/frontend_config"]

EXPOSE 80 8020

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["/app/docker/runtime/healthcheck.sh"]

ENTRYPOINT ["/app/docker/runtime/entrypoint.sh"]
