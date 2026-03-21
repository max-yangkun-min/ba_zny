# 预装 Blade Agent Python 依赖的 base（与 multi-agent 的 backend.base 同源，按 UV workspace 调整）。
# 构建并推送后供 cicd/Dockerfile 使用：
#   docker build -f cicd/backend.base.Dockerfile -t registry.cn-beijing.aliyuncs.com/bladeai/blade-agent-backend-base:latest .
FROM registry.cn-beijing.aliyuncs.com/bladeai/python:3.12-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN sed -i 's/deb.debian.org/mirrors.aliyun.com/g' /etc/apt/sources.list.d/debian.sources && \
    sed -i 's/security.debian.org/mirrors.aliyun.com/g' /etc/apt/sources.list.d/debian.sources

RUN apt-get update && \
    apt-get install -y curl git pandoc \
    -o Dpkg::Options::="--force-confdef" \
    -o Dpkg::Options::="--force-confold" && \
    rm -rf /var/lib/apt/lists/*

RUN pip install uv -i https://mirrors.aliyun.com/pypi/simple/

WORKDIR /app

COPY pyproject.toml uv.lock ./
COPY core ./core
COPY tui ./tui
COPY server ./server

ENV UV_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/
RUN uv venv .venv && \
    uv sync --no-cache --no-dev

ENV PATH="/app/.venv/bin:$PATH"

RUN python -c "import tiktoken; tiktoken.get_encoding('cl100k_base'); print('tiktoken cl100k_base encoding cached successfully')"
