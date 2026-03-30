# syntax=docker/dockerfile:1.7

FROM node:24-alpine AS web-build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

WORKDIR /app/web

RUN corepack enable

COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
COPY web/apps/web/package.json apps/web/package.json
COPY web/packages/core/package.json packages/core/package.json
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

COPY --from=ghcr.io/astral-sh/uv:0.9.18 /uv /uvx /usr/local/bin/

COPY pyproject.toml uv.lock ./
COPY core/pyproject.toml core/pyproject.toml
COPY server/pyproject.toml server/pyproject.toml
COPY tui/pyproject.toml tui/pyproject.toml

RUN --mount=type=cache,id=blade-agent-uv-cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-workspace

COPY core ./core
COPY server ./server
COPY tui ./tui

RUN --mount=type=cache,id=blade-agent-uv-cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev


FROM python:3.12-slim AS runtime

ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    BLADE_AGENT_HOST=0.0.0.0 \
    BLADE_AGENT_PORT=8927 \
    FRONTEND_DIST_DIR=/app/web/apps/web/dist \
    FRONTEND_CONFIG_DIR=/app/data/frontend_config \
    WORKSPACE_PATH=/app/workspace \
    SKILLS_PATH=/app/agent_env/skills

WORKDIR /app

RUN apt-get update && \
    apt-get install -y --no-install-recommends curl git pandoc && \
    rm -rf /var/lib/apt/lists/*

COPY --from=python-build /app /app
COPY --from=web-build /app/web/apps/web/dist /app/web/apps/web/dist

RUN mkdir -p /app/data/frontend_config /app/workspace /app/agent_env/skills

VOLUME ["/app/data/frontend_config"]

EXPOSE 8927

CMD ["blade-agent"]
