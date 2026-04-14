# syntax=docker/dockerfile:1.7

ARG CASDOOR_BASE_IMAGE=docker.io/casbin/casdoor@sha256:5d099466bb07c528edeefb064153fff8debf54ee0e055f71da5590edfa046d7e

FROM ${CASDOOR_BASE_IMAGE}

LABEL org.opencontainers.image.title="blade-casdoor" \
      org.opencontainers.image.description="Blade Agent 定制 Casdoor 镜像，内置品牌资源与默认配置" \
      org.opencontainers.image.source="https://github.com/blade-hq/blade-agent"

# 说明：
# 1. casdoor/brand/index.html 中引用的 bundle 文件名与基础镜像强绑定；
# 2. 升级基础镜像时，需要先确认新镜像里的前端 bundle 名，再重新生成 brand/index.html 并更新上面的 digest。
COPY casdoor/brand /web/build/brand
COPY casdoor/brand/index.html /web/build/index.html
COPY casdoor/brand/img/casdoor-logo_1185x256.png /web/build/img/casdoor-logo_1185x256.png
COPY casdoor/brand/img/casdoor-logo_1185x256_dark.png /web/build/img/casdoor-logo_1185x256_dark.png
COPY casdoor/brand/img/favicon.png /web/build/img/favicon.png
COPY casdoor/brand/site/casdoor/favicon.png /web/build/site/casdoor/favicon.png
COPY casdoor/brand/site/casdoor/manifest.json /web/build/site/casdoor/manifest.json
COPY casdoor/brand/img/casbin/favicon.ico /web/build/img/casbin/favicon.ico

COPY casdoor/app.conf /conf/app.conf
COPY casdoor/init_data.json /init_data.json
