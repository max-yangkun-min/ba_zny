# 与 multi-agent 的 web-client.base 对齐：在官方 nginx:alpine 上预留静态资源层（如字体）。
# 构建并推送后供 cicd/web.Dockerfile 使用：
#   docker build -f cicd/web.base.Dockerfile -t registry.cn-beijing.aliyuncs.com/bladeai/blade-agent-web-base:latest web
#
# 若日后在 apps/web/public/fonts 下放字体，可取消注释下行（构建上下文为 web/）：
FROM registry.cn-beijing.aliyuncs.com/bladeai/nginx:alpine

# COPY --chmod=755 apps/web/public/fonts /usr/share/nginx/html/fonts
