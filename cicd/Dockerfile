# Backend: core + server + tui in one image (uv workspace). Default CMD: HTTP server.
# 需先构建并推送 blade-agent-backend-base（见 cicd/backend.base.Dockerfile）。
# Build: docker build -f cicd/Dockerfile -t blade-agent:latest .
FROM registry.cn-beijing.aliyuncs.com/bladeai/blade-agent-backend-base:latest

WORKDIR /app

COPY pyproject.toml uv.lock ./
COPY core ./core
COPY tui ./tui
COPY server ./server

RUN uv sync --no-cache --no-dev

ENV PATH="/app/.venv/bin:$PATH"
ENV PYTHONUNBUFFERED=1

EXPOSE 8927

# Override with e.g. blade-tui, or python -m blade_agent.tui / uvicorn ...
CMD ["blade-agent"]
