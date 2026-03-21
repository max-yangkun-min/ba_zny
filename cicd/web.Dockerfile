# Vite web app (apps/web) → nginx static. Build context: web/
# 需先构建并推送 blade-agent-web-base（见 cicd/web.base.Dockerfile）。
# Build: docker build -f cicd/web.Dockerfile -t blade-agent-web:latest web
FROM registry.cn-beijing.aliyuncs.com/bladeai/node:24-alpine3.23 AS builder

WORKDIR /app

RUN npm install -g pnpm

COPY . .

# prepare 在无 .git 时 no-op；勿用 --ignore-scripts，否则 @tailwindcss/oxide 等依赖的脚本无法跑
RUN pnpm install --frozen-lockfile --registry https://registry.npmmirror.com
RUN pnpm build

FROM registry.cn-beijing.aliyuncs.com/bladeai/blade-agent-web-base:latest

COPY --from=builder /app/apps/web/dist /usr/share/nginx/html/
COPY nginx.docker.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
