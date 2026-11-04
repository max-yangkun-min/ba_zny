FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@10.33.0
WORKDIR /repo/web
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml web/tsconfig.base.json ./
COPY web/scripts/install-git-hooks.cjs ./scripts/install-git-hooks.cjs
COPY web/packages ./packages
COPY apps/orgnizational-agent ../apps/orgnizational-agent
# OA 不在默认 workspace 里；构建镜像时临时加入，保证使用同一提交的 agent-client。
RUN sed -i '/^packages:/a\  - ../apps/orgnizational-agent' pnpm-workspace.yaml
RUN pnpm install --no-frozen-lockfile --filter @agent/organizational-agent...
ARG ORGA_VERSION
ENV ORGA_VERSION=$ORGA_VERSION
RUN pnpm --filter @agent/organizational-agent build
RUN pnpm --filter @agent/organizational-agent --prod deploy --legacy /prod/orga

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /prod/orga ./
RUN mkdir -p /app/data /app/.data-backups && chown -R node:node /app/data /app/.data-backups
USER node
ENV NODE_ENV=production
ENV OA_HOST=0.0.0.0
ENV OA_PORT=3102
ENV OA_DATA_DIR=/app/data
EXPOSE 3102
CMD ["node", "dist/server/index.js"]
