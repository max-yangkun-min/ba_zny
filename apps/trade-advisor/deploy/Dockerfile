FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@10.33.0
WORKDIR /repo/web
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml web/tsconfig.base.json ./
COPY web/scripts ./scripts
COPY web/packages ./packages
COPY apps/trade-advisor ../apps/trade-advisor
RUN pnpm --filter @agent/trade-advisor... install --frozen-lockfile
RUN pnpm --filter @agent/trade-advisor... build

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates && rm -rf /var/lib/apt/lists/*
COPY apps/trade-advisor/requirements-sdk.txt apps/trade-advisor/requirements-history.txt /tmp/
RUN python3 -m venv /opt/trade-advisor/venv && /opt/trade-advisor/venv/bin/pip install --no-cache-dir -r /tmp/requirements-sdk.txt
RUN python3 -m venv /opt/trade-advisor/history-venv && /opt/trade-advisor/history-venv/bin/pip install --no-cache-dir -r /tmp/requirements-history.txt
WORKDIR /app
COPY apps/trade-advisor/deploy/runtime-package.json ./package.json
RUN npm install --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /repo/apps/trade-advisor/dist ./dist
COPY apps/trade-advisor/scripts ./scripts
COPY apps/trade-advisor/builtin ./builtin
COPY apps/trade-advisor/public ./public
RUN mkdir -p /app/data && chown node:node /app/data && chown -R node:node /opt/trade-advisor/venv/lib/python3.11/site-packages/tdxaidata/lib
ENV TRADE_ADVISOR_HOST=0.0.0.0 TRADE_ADVISOR_PYTHON=/opt/trade-advisor/venv/bin/python TRADE_HISTORY_PYTHON=/opt/trade-advisor/history-venv/bin/python TZ=Asia/Shanghai PYTHONUNBUFFERED=1
USER node
EXPOSE 21031
CMD ["node", "dist/server/index.js", "--config=/app/config.local.json"]
