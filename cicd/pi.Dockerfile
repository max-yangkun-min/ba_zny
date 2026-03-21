# Pi 原型：pnpm 安装 → tsc 构建 → Node 运行（TUI / server 由启动命令决定）。
# Base：阿里云 node:20-alpine（与 web 构建一致）；含原生模块需编译依赖。
# 构建：docker build -f cicd/pi.Dockerfile -t blade-agent-pi:latest pi-prototype
FROM registry.cn-beijing.aliyuncs.com/bladeai/node:24-alpine3.23 AS builder

RUN sed -i 's#https\?://dl-cdn.alpinelinux.org/alpine#http://mirrors.tuna.tsinghua.edu.cn/alpine#g' /etc/apk/repositories
RUN apk add --no-cache python3 make g++ libc6-compat

WORKDIR /app

COPY package.json pnpm-lock.yaml ./

RUN npm install -g pnpm@10.28.1
RUN pnpm install --frozen-lockfile --registry https://registry.npmmirror.com

COPY . .
RUN pnpm run build

FROM registry.cn-beijing.aliyuncs.com/bladeai/node:24-alpine3.23

WORKDIR /app

RUN sed -i 's#https\?://dl-cdn.alpinelinux.org/alpine#http://mirrors.tuna.tsinghua.edu.cn/alpine#g' /etc/apk/repositories
RUN apk add --no-cache fd ripgrep

ENV NODE_ENV=production

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/pnpm-lock.yaml ./pnpm-lock.yaml
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/builtin_skills ./builtin_skills

# 默认 TUI；HTTP server：docker run ... node dist/server.js
CMD ["node", "dist/index.js"]
