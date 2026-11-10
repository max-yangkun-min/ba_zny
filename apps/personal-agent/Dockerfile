FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@10.33.0
WORKDIR /repo/web
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./
COPY web/scripts/install-git-hooks.cjs ./scripts/install-git-hooks.cjs
COPY web/tsconfig.base.json ./tsconfig.base.json
COPY web/packages/agent-context ./packages/agent-context
COPY web/packages/agent-context-react ./packages/agent-context-react
COPY web/packages/agent-client ./packages/agent-client
COPY web/packages/agent-react ./packages/agent-react
COPY web/packages/ui ./packages/ui
COPY web/apps/web/public/tailwindcss.js ./apps/web/public/tailwindcss.js
COPY apps/personal-agent ../apps/personal-agent
RUN pnpm --filter @agent/personal-agent... install --frozen-lockfile
ARG PA_VERSION
RUN PA_VERSION="$PA_VERSION" pnpm --filter @agent/personal-agent... build
RUN pnpm --filter @agent/personal-agent package:production /prod/personal-agent

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /prod/personal-agent ./
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3100
CMD ["node", "dist/server/index.js", "--config=/app/config.local.json"]
