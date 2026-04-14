# syntax=docker/dockerfile:1.7

ARG CASDOOR_BASE_IMAGE=ghcr.io/blade-hq/casdoor-offline@sha256:08645a9e2fde6a82c6110e6c7067699380fb6de2e04f7074e8dcef02f150bc82

FROM ${CASDOOR_BASE_IMAGE}

LABEL org.opencontainers.image.title="blade-casdoor" \
      org.opencontainers.image.description="Blade Agent 定制 Casdoor 镜像，内置品牌资源与默认配置" \
      org.opencontainers.image.source="https://github.com/blade-hq/blade-agent"

# 说明：
# 1. casdoor/brand/index.html 中引用的 bundle 文件名与基础镜像强绑定；
# 2. 升级基础镜像时，需要先从新镜像重新生成 brand/index.html，再更新上面的 digest。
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
