# blade-sandbox:default
# 统一沙盒镜像：Python 3.12 + Bash + Node.js + .NET SDK 8.0 + 全套办公/科学/影音/服务依赖
# 用途：所有 sandbox.type 共用同一镜像,type 仅用于容器池分组
#
# 依赖清单按域拆成同目录的几个文本文件,便于增删评审,也容易做缓存命中：
#   - apt-packages.txt           系统 cli + 字体 + 各类运行期 lib
#   - requirements-sci.txt       数值 / 数据分析 / 机器学习 / 制图
#   - requirements-office.txt    Word / Excel / PPT / PDF / Markdown / CSV
#   - requirements-media.txt     图像 / 音视频 / OCR / OpenCV
#   - requirements-web.txt       FastAPI / Flask / Django / DB / 队列 / HTTP
#   - requirements-ai.txt        LangChain / LLM SDK / NLP / 向量库
#
# 拆开层的策略：变化频率低的(apt + sci + office)放前,变化频率高的(web + ai)放后,
# 让常改的应用层 dep 不打掉重依赖缓存。

# 构建期镜像源参数：默认走清华公共源,gpu23 self-hosted runner 上由
# workflow 覆盖为宿主 LAN 内的 Nexus 代理。与 cicd/Dockerfile.release 保持一致。
ARG PYTHON_IMAGE=python:3.12-slim
ARG DOTNET_SDK_IMAGE=mcr.microsoft.com/dotnet/sdk:8.0
ARG NODE_IMAGE=node:24-slim

# ---- Node.js runtime -------------------------------------------------------
# 与 CI 使用同一 LTS 大版本，避免 Debian 仓库中的旧版 Node.js 无法运行新版 pnpm。
FROM ${NODE_IMAGE} AS node-runtime

# ---- minimax-docx builder（独立 stage，缓存友好）-------------------------
# 层 1: SDK 镜像本身（极少变）
# 层 2: NuGet restore（仅 csproj 变时才失效）
# 层 3: dotnet publish（源码变时才失效）
# 主镜像从本 stage 既 COPY 自包含 CLI 二进制，也 COPY 整套 .NET SDK（启用写 C# 路径）。
FROM ${DOTNET_SDK_IMAGE} AS minimax-docx-builder
ARG TARGETARCH

COPY docker/sandbox-images/default/minimax-docx-src/MiniMaxAIDocx.Cli/MiniMaxAIDocx.Cli.csproj /src/MiniMaxAIDocx.Cli/
COPY docker/sandbox-images/default/minimax-docx-src/MiniMaxAIDocx.Core/MiniMaxAIDocx.Core.csproj /src/MiniMaxAIDocx.Core/
RUN dotnet restore /src/MiniMaxAIDocx.Cli/MiniMaxAIDocx.Cli.csproj

COPY docker/sandbox-images/default/minimax-docx-src/ /src/
RUN DOTNET_RID="linux-$([ "$TARGETARCH" = "amd64" ] && echo x64 || echo $TARGETARCH)" && \
    dotnet publish /src/MiniMaxAIDocx.Cli/MiniMaxAIDocx.Cli.csproj \
    -c Release -r "$DOTNET_RID" --self-contained true \
    -p:PublishSingleFile=true -p:PublishTrimmed=false \
    -o /out

# ---- 主镜像 ---------------------------------------------------------------
FROM ${PYTHON_IMAGE}

ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG APT_HTTP_PROXY=
ARG UV_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG PYTHON_INDEX_TRUSTED_HOST=
ARG NPM_CONFIG_REGISTRY=https://registry.npmmirror.com

ARG APT_MIRROR
ARG APT_HTTP_PROXY
ARG UV_INDEX_URL
ARG PYTHON_INDEX_TRUSTED_HOST
ARG NPM_CONFIG_REGISTRY

# pip 稳定性：增加超时与重试,缓解网络抖动导致的下载失败 / hash mismatch
# 超时调大到 600s：内网 Nexus 代理回源大 wheel(如 nvidia-nccl-cu12 约 400MB)较慢,
# 120s 读超时不够,会在大包上反复 ReadTimeout 直至构建失败
ENV DEBIAN_FRONTEND=noninteractive \
    PIP_DEFAULT_TIMEOUT=600 \
    PIP_RETRIES=5 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_INDEX_URL=${UV_INDEX_URL} \
    PIP_TRUSTED_HOST=${PYTHON_INDEX_TRUSTED_HOST}

# ---- 系统软件包 ----------------------------------------------------------
# 一次装齐,接受 ttf-mscorefonts EULA。`grep -v` 过滤掉注释/空行。
COPY docker/sandbox-images/default/apt-packages.txt /tmp/apt-packages.txt
RUN --mount=type=cache,id=blade-sandbox-corefonts,target=/var/cache/msttcorefonts,sharing=locked \
    set -e; \
    step_start="$(date +%s)"; \
    echo "sandbox build step start: apt packages $(date -Is)"; \
    sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && \
    if [ -n "${APT_HTTP_PROXY}" ]; then \
        printf 'Acquire::http::Proxy "%s";\n' "${APT_HTTP_PROXY}" > /etc/apt/apt.conf.d/01proxy; \
    fi && \
    sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    echo "ttf-mscorefonts-installer msttcorefonts/accepted-mscorefonts-eula select true" \
        | debconf-set-selections && \
    echo "ttf-mscorefonts-installer msttcorefonts/savedir string /var/cache/msttcorefonts" \
        | debconf-set-selections && \
    corefonts_ready=true; \
    for font in \
        "0524fe42951adc3a7eb870e32f0920313c71f170c859b5f770d82b4ee111e970 andale32.exe" \
        "85297a4d146e9c87ac6f74822734bdee5f4b2a722d7eaa584b7f2cbf76f478f6 arial32.exe" \
        "a425f0ffb6a1a5ede5b979ed6177f4f4f4fdef6ae7c302a7b7720ef332fec0a8 arialb32.exe" \
        "9c6df3feefde26d4e41d4a4fe5db2a89f9123a772594d7f59afd062625cd204e comic32.exe" \
        "bb511d861655dde879ae552eb86b134d6fae67cb58502e6ff73ec5d9151f3384 courie32.exe" \
        "2c2c7dcda6606ea5cf08918fb7cd3f3359e9e84338dc690013f20cd42e930301 georgi32.exe" \
        "6061ef3b7401d9642f5dfdb5f2b376aa14663f6275e60a51207ad4facf2fccfb impact32.exe" \
        "db56595ec6ef5d3de5c24994f001f03b2a13e37cee27bc25c58f6f43e8f807ab times32.exe" \
        "5a690d9bb8510be1b8b4fe49f1f2319651fe51bbe54775ddddd8ef0bd07fdac9 trebuc32.exe" \
        "c1cb61255e363166794e47664e2f21af8e3a26cb6346eb8d2ae2fa85dd5aad96 verdan32.exe" \
        "64595b5abc1080fba8610c5c34fab5863408e806aafe84653ca8575bed17d75a webdin32.exe"; do \
        sha="${font%% *}"; \
        file="${font#* }"; \
        if ! printf '%s  %s\n' "${sha}" "/var/cache/msttcorefonts/${file}" | sha256sum -c - >/dev/null 2>&1; then \
            corefonts_ready=false; \
            break; \
        fi; \
    done; \
    if [ "${corefonts_ready}" = "true" ]; then \
        echo "sandbox corefonts cache: hit /var/cache/msttcorefonts"; \
        echo "ttf-mscorefonts-installer msttcorefonts/dldir string /var/cache/msttcorefonts" \
            | debconf-set-selections; \
    else \
        echo "sandbox corefonts cache: miss /var/cache/msttcorefonts"; \
    fi && \
    grep -vE '^\s*(#|$)' /tmp/apt-packages.txt | xargs apt-get install -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists/* /tmp/apt-packages.txt; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: apt packages $(date -Is) elapsed=$((step_end - step_start))s"

# 官方 Node.js 镜像已提供与当前架构匹配的二进制及 npm；仅复制所需文件，避免覆盖
# Python 基础镜像中 /usr/local 下的其他工具。npm 与 npx 在官方镜像中是相对链接，
# 需要在目标 stage 重建；逐文件 COPY 会解引用链接并破坏脚本的相对模块路径。
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# 与仓库前端工具链保持一致。通过 npm 安装而非 Corepack，兼容内网 Nexus npm 代理。
RUN npm install -g pnpm@10.33.0 --registry="${NPM_CONFIG_REGISTRY}" && \
    node --version && \
    pnpm --version

RUN set -e; \
    step_start="$(date +%s)"; \
    echo "sandbox build step start: upgrade pip $(date -Is)"; \
    pip install --no-cache-dir --upgrade pip; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: upgrade pip $(date -Is) elapsed=$((step_end - step_start))s"

RUN cat > /usr/local/bin/pip-install-timed <<'SH' && chmod +x /usr/local/bin/pip-install-timed
#!/bin/sh
set -eu

requirements_file="$1"
section_name="$2"
section_start="$(date +%s)"
echo "sandbox build step start: ${section_name} $(date -Is)"

grep -vE '^[[:space:]]*(#|$)' "${requirements_file}" | while IFS= read -r package; do
    package_start="$(date +%s)"
    echo "sandbox pip package start: ${section_name} package=${package} $(date -Is)"
    pip install "${package}"
    package_end="$(date +%s)"
    echo "sandbox pip package done: ${section_name} package=${package} $(date -Is) elapsed=$((package_end - package_start))s"
done

rm "${requirements_file}"
section_end="$(date +%s)"
echo "sandbox build step done: ${section_name} $(date -Is) elapsed=$((section_end - section_start))s"
SH

# ---- Python 依赖（按域分层,缓存友好）----------------------------------
# 1) 科学计算（变化最少,放最前）
COPY docker/sandbox-images/default/requirements-sci.txt /tmp/requirements-sci.txt
RUN --mount=type=cache,id=blade-sandbox-pip,target=/root/.cache/pip,sharing=locked \
    pip-install-timed /tmp/requirements-sci.txt requirements-sci

# 2) 办公文档
COPY docker/sandbox-images/default/requirements-office.txt /tmp/requirements-office.txt
RUN --mount=type=cache,id=blade-sandbox-pip,target=/root/.cache/pip,sharing=locked \
    pip-install-timed /tmp/requirements-office.txt requirements-office

# 3) 影音 / 图像
COPY docker/sandbox-images/default/requirements-media.txt /tmp/requirements-media.txt
RUN --mount=type=cache,id=blade-sandbox-pip,target=/root/.cache/pip,sharing=locked \
    pip-install-timed /tmp/requirements-media.txt requirements-media

# 4) Web 服务（中等变化频率）
COPY docker/sandbox-images/default/requirements-web.txt /tmp/requirements-web.txt
RUN --mount=type=cache,id=blade-sandbox-pip,target=/root/.cache/pip,sharing=locked \
    pip-install-timed /tmp/requirements-web.txt requirements-web

# 5) AI / NLP / 向量库（变化最频繁,放最后）
COPY docker/sandbox-images/default/requirements-ai.txt /tmp/requirements-ai.txt
RUN --mount=type=cache,id=blade-sandbox-pip,target=/root/.cache/pip,sharing=locked \
    pip-install-timed /tmp/requirements-ai.txt requirements-ai

# ---- 清理 apt 缓存 ------------------------------------------------------
RUN set -e; \
    step_start="$(date +%s)"; \
    echo "sandbox build step start: apt cleanup $(date -Is)"; \
    apt-get autoremove -y && \
    rm -rf /var/lib/apt/lists/*; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: apt cleanup $(date -Is) elapsed=$((step_end - step_start))s"

# ---- chromium（供内置 skill「文档预览图」把 HTML 渲染成 PDF 再转图片）----
# 必须放在 apt 清理之后：`playwright install --with-deps chromium` 经 apt 装的运行库
# 不被任何 apt 包依赖，若在 autoremove 之前安装会被一并清掉。
# 浏览器装到 /opt/blade/playwright（与本机镜像既有约定一致）而非默认的 ~/.cache：
# 持久化 user-home 卷会挂载遮蔽 /root，缓存放 /root 下运行期会消失。
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/blade/playwright
RUN set -e; \
    step_start="$(date +%s)"; \
    echo "sandbox build step start: playwright chromium $(date -Is)"; \
    playwright install --with-deps chromium && \
    chmod -R a+rX /opt/blade/playwright && \
    rm -rf /var/lib/apt/lists/*; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: playwright chromium $(date -Is) elapsed=$((step_end - step_start))s"

RUN mkdir -p "/root/智能助手工作空间" /opt/blade/skills /opt/blade/sandbox-meta /etc/matplotlib

# Matplotlib 默认不按 glyph 自动切到 CJK 字体；即使镜像已安装中文字体，
# 不配置时中文标题/标签仍会落到 DejaVu Sans 并显示方框。
COPY docker/sandbox-images/default/matplotlibrc /etc/matplotlib/matplotlibrc

# AGENTS.md：沙盒环境描述，host 启动时注入 system prompt。
# 烘焙到 /opt/blade/sandbox-meta（不被挂载遮蔽）；host 直接从这里读。
# 不能放 /root/.blade —— 持久化 user-home 卷会把整个 /root 挂载遮蔽掉，文档会丢。
COPY docker/sandbox-images/default/AGENTS.md.tmpl /opt/blade/sandbox-meta/AGENTS.md
# 完整包清单：智能体需要确认某个包是否存在/查精确版本时读这里
COPY docker/sandbox-images/default/apt-packages.txt \
     docker/sandbox-images/default/requirements-sci.txt \
     docker/sandbox-images/default/requirements-office.txt \
     docker/sandbox-images/default/requirements-media.txt \
     docker/sandbox-images/default/requirements-web.txt \
     docker/sandbox-images/default/requirements-ai.txt \
     /opt/blade/sandbox-meta/

ENV HOME=/root \
    MPLCONFIGDIR=/etc/matplotlib

# GitHub 访问代理：国内网络直连 github.com 常超时，统一改写到 ghfast.top 镜像。
# 固化到镜像后，沙盒内 git clone、pip install git+https、go get 等都自动走代理。
RUN git config --global url."https://ghfast.top/https://github.com/".insteadOf "https://github.com/"

# ---- minimax-docx CLI（从 builder stage 拷贝发布产物）---------------------
COPY --from=minimax-docx-builder /out/ /usr/local/lib/minimax-docx/
RUN ln -s /usr/local/lib/minimax-docx/MiniMaxAIDocx.Cli /usr/local/bin/minimax-docx

# ---- .NET SDK 8.0 + 预热 NuGet 缓存 + minimax-docx 源码 --------------------
# 启用 minimax-docx 技能的「写 C#」结构化路径（表格/分栏/图片/样式等 CLI 表达不了的）。
# SDK 直接从 minimax-docx-builder（即 dotnet/sdk:8.0）整目录拷入；libicu 由基础镜像
# 已自带（Debian 13 的 libicu76），无需额外 apt 安装。
# NuGet 全局缓存与 dotnet home 放 /opt：持久化 user-home 卷会挂载遮蔽 /root，
# 放 /root 下的缓存运行时会消失。
COPY --from=minimax-docx-builder /usr/share/dotnet /usr/share/dotnet
RUN ln -sf /usr/share/dotnet/dotnet /usr/local/bin/dotnet
ENV DOTNET_ROOT=/usr/share/dotnet \
    NUGET_PACKAGES=/opt/blade/nuget \
    DOTNET_CLI_HOME=/opt/blade/dotnet-home \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
# 源码（供智能体写 C# 时 ProjectReference 复用 Core，并拷其中的 NuGet.Config）
# + 华为云 NuGet 源 + 预还原 OpenXML 依赖到 /opt/blade/nuget（运行期离线即可编译）。
COPY docker/sandbox-images/default/minimax-docx-src/ /opt/blade/minimax-docx-src/
RUN printf '%s\n' \
      '<?xml version="1.0" encoding="utf-8"?>' \
      '<configuration>' \
      '  <packageSources>' \
      '    <clear />' \
      '    <add key="huaweicloud" value="https://repo.huaweicloud.com/repository/nuget/v3/index.json" />' \
      '  </packageSources>' \
      '</configuration>' > /opt/blade/minimax-docx-src/NuGet.Config \
 && dotnet build /opt/blade/minimax-docx-src/MiniMaxAIDocx.Cli/MiniMaxAIDocx.Cli.csproj -c Release \
 && chmod -R a+rX /opt/blade/nuget /opt/blade/dotnet-home /opt/blade/minimax-docx-src

WORKDIR /root

CMD ["sleep", "infinity"]
