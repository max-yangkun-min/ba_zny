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
#   - frontend-template-package.json / -pnpm-lock.yaml
#                                software-factory-starter 模板（Blade Hub）用到的
#                                前端依赖，预热 pnpm store，跟模板仓库版本保持同步
#
# 拆开层的策略：变化频率低的(apt + sci + office)放前,变化频率高的(web + ai)放后,
# 让常改的应用层 dep 不打掉重依赖缓存。

# 构建期镜像源参数：默认走清华公共源,gpu23 self-hosted runner 上由
# workflow 覆盖为宿主 LAN 内的 Nexus 代理。与 cicd/Dockerfile.release 保持一致。
ARG PYTHON_IMAGE=python:3.12-slim
ARG DOTNET_SDK_IMAGE=mcr.microsoft.com/dotnet/sdk:8.0
ARG NODE_IMAGE=node:24-slim
ARG MINIMAX_DOCX_COMMIT=60aaae52bb2af8162732751a4332f62a5fef518b
ARG MINIMAX_DOCX_ARCHIVE_SHA256=83715bcaf8ca5577fe352d67ba55193e7f9b6e9c7d9692376e4c2e3a7dfa853b

# ---- Node.js runtime -------------------------------------------------------
# 与 CI 使用同一 LTS 大版本，避免 Debian 仓库中的旧版 Node.js 无法运行新版 pnpm。
FROM ${NODE_IMAGE} AS node-runtime

# ---- MiniMax DOCX + .NET SDK ----------------------------------------------
# BladeHub 分发完整 Skill；这里从官方固定 commit 构建 CLI 并预热 NuGet，
# 使智能体在断网沙盒中仍能修改 Skill 自带的 C# Samples 后直接编译。
FROM ${DOTNET_SDK_IMAGE} AS minimax-docx-builder
ARG TARGETARCH
ARG MINIMAX_DOCX_COMMIT
ARG MINIMAX_DOCX_ARCHIVE_SHA256
ENV NUGET_PACKAGES=/opt/blade/nuget \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
RUN set -e; \
    archive=/tmp/minimax-skills.tar.gz; \
    root="skills-${MINIMAX_DOCX_COMMIT}"; \
    curl --fail --location --retry 3 \
        "https://github.com/MiniMax-AI/skills/archive/${MINIMAX_DOCX_COMMIT}.tar.gz" \
        --output "$archive"; \
    echo "${MINIMAX_DOCX_ARCHIVE_SHA256}  $archive" | sha256sum -c -; \
    mkdir -p /src/minimax-docx; \
    tar -xzf "$archive" --strip-components=3 -C /src/minimax-docx \
        "$root/skills/minimax-docx"; \
    case "${TARGETARCH}" in \
        amd64) dotnet_rid=linux-x64 ;; \
        arm64) dotnet_rid=linux-arm64 ;; \
        *) echo "unsupported MiniMax DOCX architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    project=/src/minimax-docx/scripts/dotnet/MiniMaxAIDocx.Cli/MiniMaxAIDocx.Cli.csproj; \
    dotnet restore "$project" -r "$dotnet_rid"; \
    dotnet publish "$project" -c Release -r "$dotnet_rid" \
        --self-contained true --no-restore \
        -p:PublishSingleFile=true -p:PublishTrimmed=false \
        -o /out; \
    /out/MiniMaxAIDocx.Cli --help >/dev/null; \
    rm -f "$archive"

# ---- 主镜像 ---------------------------------------------------------------
FROM ${PYTHON_IMAGE}

ARG TARGETARCH
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG APT_HTTP_PROXY=
ARG UV_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG PYTHON_INDEX_TRUSTED_HOST=
ARG NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
ARG DUCKDB_VERSION=1.5.4
ARG OFFICECLI_VERSION=1.0.139
ARG GH_CLI_VERSION=2.98.0
ARG LARK_CLI_VERSION=1.0.90
ARG WECOM_CLI_VERSION=1.2.0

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

# GitHub、飞书与企业微信连接由 Agent 直接调用官方 CLI；固定版本随镜像预装，运行时不下载。
RUN set -e; \
    case "${TARGETARCH}" in amd64|arm64) cli_arch="${TARGETARCH}" ;; *) echo "unsupported CLI architecture: ${TARGETARCH}" >&2; exit 1 ;; esac; \
    gh_archive="gh_${GH_CLI_VERSION}_linux_${cli_arch}.tar.gz"; \
    gh_base="https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}"; \
    curl --fail --location --retry 3 "${gh_base}/${gh_archive}" --output "/tmp/${gh_archive}"; \
    curl --fail --location --retry 3 "${gh_base}/gh_${GH_CLI_VERSION}_checksums.txt" --output /tmp/gh-checksums.txt; \
    cd /tmp; \
    grep " ${gh_archive}$" gh-checksums.txt | sha256sum -c -; \
    tar -xzf "${gh_archive}"; \
    install -m 0755 "gh_${GH_CLI_VERSION}_linux_${cli_arch}/bin/gh" /usr/local/bin/gh; \
    lark_archive="lark-cli-${LARK_CLI_VERSION}-linux-${cli_arch}.tar.gz"; \
    lark_base="https://github.com/larksuite/cli/releases/download/v${LARK_CLI_VERSION}"; \
    curl --fail --location --retry 3 "${lark_base}/${lark_archive}" --output "/tmp/${lark_archive}"; \
    curl --fail --location --retry 3 "${lark_base}/checksums.txt" --output /tmp/lark-checksums.txt; \
    grep " ${lark_archive}$" /tmp/lark-checksums.txt | sha256sum -c -; \
    tar -xzf "/tmp/${lark_archive}" -C /tmp; \
    install -m 0755 /tmp/lark-cli /usr/local/bin/lark-cli; \
    rm -rf "/tmp/${gh_archive}" /tmp/gh-checksums.txt "gh_${GH_CLI_VERSION}_linux_${cli_arch}" \
        "/tmp/${lark_archive}" /tmp/lark-checksums.txt /tmp/lark-cli /tmp/CHANGELOG.md /tmp/LICENSE /tmp/README.md; \
    gh --version; \
    lark-cli --help >/dev/null

# WeCom CLI 通过 npm 分发并携带当前架构的可选原生包；固定版本避免运行时漂移。
RUN npm install --global "@wecom/cli@${WECOM_CLI_VERSION}" --registry="${NPM_CONFIG_REGISTRY}" \
    && wecom-cli --help >/dev/null

# pnpm 默认 store 在 $HOME/.local/share/pnpm/store，也就是 /root/... 下——但持久沙盒
# 启动时会把整个 /root 用宿主机上的用户目录整体 bind-mount 覆盖掉（见
# host/src/blade_agent/host/sandbox/_docker_mount_validation.py 的 CONTAINER_HOME），
# 这一步在镜像构建期往 /root 下写的任何东西，运行期都会被这层挂载完全遮住，等于
# 白预热（实测复现过：真实把一个空目录挂到 /root 上，/root/.local/share/pnpm/store
# 确实变空）。改用 /opt/blade/ 下的路径——这一层不在挂载范围内，会随镜像层一起
# 保留下来，构建期和运行期都吃得到。
ENV PNPM_HOME=/opt/blade/pnpm-home \
    npm_config_store_dir=/opt/blade/pnpm-store

# ---- 前端起步模板依赖预热 --------------------------------------------------
# software-factory-starter 模板（Blade Hub `software-factory` org 下
# `template--software-factory-starter`：React + Vite + Tailwind CSS v4 +
# shadcn/ui + PocketBase）用到的包版本，跟 pip 那几份 requirements 文件是同一个
# 目的——deploy.sh 的 `up` 每次都会无条件重跑一遍 pnpm hoisted 转换（切
# node-linker 模式后 `pnpm install --offline`，见 deploy/SKILL.md 和 deploy.sh
# 里"打包前先转 hoisted"那段），这一步认的是 pnpm 本地 store 里有没有缓存过对应
# 包版本，不是 node_modules 里有没有文件——不预热，模板项目在完全离线的部署
# 环境里这一步会失败。这里直接复用模板仓库本身的 package.json + pnpm-lock.yaml
# （而不是手动罗列一份包清单），保证预热的版本跟模板实际用的版本不会漂移：
# 模板升级依赖时，把这两个文件同步更新一遍即可，不用维护第二份清单。
COPY docker/sandbox-images/default/frontend-template-package.json /tmp/frontend-template/package.json
COPY docker/sandbox-images/default/frontend-template-pnpm-lock.yaml /tmp/frontend-template/pnpm-lock.yaml
RUN set -e; \
    step_start="$(date +%s)"; \
    echo "sandbox build step start: frontend-template-packages $(date -Is)"; \
    cd /tmp/frontend-template && pnpm install --frozen-lockfile; \
    cd /; rm -rf /tmp/frontend-template; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: frontend-template-packages $(date -Is) elapsed=$((step_end - step_start))s"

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

# OfficeCLI 负责 Office 文档的语义读取；DuckDB 负责大型表格的 SQL 分析。
# 两者固定版本随镜像交付，DuckDB Excel 扩展运行期不访问扩展仓库。
RUN set -e; \
    case "${TARGETARCH}" in \
        amd64) officecli_arch=x64 ;; \
        arm64) officecli_arch=arm64 ;; \
        *) echo "unsupported OfficeCLI architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    officecli_asset="officecli-linux-${officecli_arch}"; \
    officecli_base="https://github.com/iOfficeAI/OfficeCLI/releases/download/v${OFFICECLI_VERSION}"; \
    curl --fail --location --retry 3 "${officecli_base}/${officecli_asset}" \
        --output "/tmp/${officecli_asset}"; \
    curl --fail --location --retry 3 "${officecli_base}/SHA256SUMS" \
        --output /tmp/officecli-SHA256SUMS; \
    cd /tmp; \
    awk -v asset="${officecli_asset}" '$2 == asset { print; found=1 } END { exit !found }' \
        officecli-SHA256SUMS | sha256sum -c -; \
    install -m 0755 "/tmp/${officecli_asset}" /usr/local/bin/officecli; \
    rm -f "/tmp/${officecli_asset}" /tmp/officecli-SHA256SUMS; \
    officecli --version

RUN set -e; \
    case "${TARGETARCH}" in \
        amd64) duckdb_arch=amd64 ;; \
        arm64) duckdb_arch=arm64 ;; \
        *) echo "unsupported DuckDB architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl --fail --location --retry 3 \
        "https://github.com/duckdb/duckdb/releases/download/v${DUCKDB_VERSION}/duckdb_cli-linux-${duckdb_arch}.zip" \
        --output /tmp/duckdb-cli.zip; \
    unzip -q /tmp/duckdb-cli.zip -d /tmp/duckdb-cli; \
    install -m 0755 /tmp/duckdb-cli/duckdb /usr/local/bin/duckdb; \
    rm -rf /tmp/duckdb-cli /tmp/duckdb-cli.zip; \
    duckdb --version

RUN set -e; \
    mkdir -p /opt/blade/duckdb-extensions; \
    duckdb -init /dev/null :memory: \
        "SET extension_directory='/opt/blade/duckdb-extensions'; INSTALL excel; LOAD excel;"; \
    chmod -R a+rX /opt/blade/duckdb-extensions
COPY docker/sandbox-images/default/duckdb-init.sql /opt/blade/duckdb-init.sql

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

# Self-built, verified wheel: no source checkout or PyPI fallback.
COPY docker/sandbox-images/default/mcp2cli/ /tmp/mcp2cli/
RUN cd /tmp/mcp2cli && sha256sum -c SHA256SUMS \
    && pip install --no-index --no-deps mcp2cli-3.7.0+blade.2-py3-none-any.whl \
    && rm -rf /tmp/mcp2cli

# ---- MCP SDK 1.x 兼容层 ----------------------------------------------------
# 场内历史代码（技能自带 MCP server、自研插件、客户脚本）按 1.x 写：
# FastMCP / streamablehttp_client / ClientSession。1.x 已进维护态但已冻结，
# 直接装一份真 SDK 比在 2.x 上复刻 API 可靠。
# 只装 mcp 本身：它的依赖与 2.x 的交集镜像里都有（pydantic / anyio /
# sse-starlette / httpx / httpx-sse / starlette / uvicorn / pyjwt / jsonschema）。
# 这个目录不在默认 sys.path 上，只有显式 PYTHONPATH 的执行环境才会看到它。
# 用法与判定见 builtin/skills/mcp2cli/SKILL.md 与 host/resources/plugin_mcp_command.py。
RUN set -e; \
    step_start="$(date +%s)"; \
    echo "sandbox build step start: mcp1 channel $(date -Is)"; \
    pip install --no-cache-dir --no-deps --target /opt/blade/pysdk/mcp1 "mcp==1.30.0"; \
    chmod -R a+rX /opt/blade/pysdk; \
    PYTHONPATH=/opt/blade/pysdk/mcp1 python3 -c "import mcp, mcp.server.fastmcp, mcp.client.sse, mcp.client.streamable_http"; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: mcp1 channel $(date -Is) elapsed=$((step_end - step_start))s"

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
     docker/sandbox-images/default/frontend-template-package.json \
     docker/sandbox-images/default/frontend-template-pnpm-lock.yaml \
     /opt/blade/sandbox-meta/

ENV HOME=/root \
    MPLCONFIGDIR=/etc/matplotlib

# GitHub 访问代理：国内网络直连 github.com 常超时，统一改写到 ghfast.top 镜像。
# 固化到镜像后，沙盒内 git clone、pip install git+https、go get 等都自动走代理。
RUN git config --global url."https://ghfast.top/https://github.com/".insteadOf "https://github.com/"

# ---- MiniMax DOCX CLI + .NET SDK 8.0 + 离线 NuGet 缓存 ---------------------
COPY --from=minimax-docx-builder /out/ /usr/local/lib/minimax-docx/
COPY --from=minimax-docx-builder /src/minimax-docx/LICENSE \
     /usr/local/share/licenses/minimax-docx/LICENSE
COPY --from=minimax-docx-builder /usr/share/dotnet /usr/share/dotnet
COPY --from=minimax-docx-builder /opt/blade/nuget /opt/blade/nuget
RUN ln -sf /usr/local/lib/minimax-docx/MiniMaxAIDocx.Cli /usr/local/bin/minimax-docx \
 && ln -sf /usr/share/dotnet/dotnet /usr/local/bin/dotnet
ENV DOTNET_ROOT=/usr/share/dotnet \
    NUGET_PACKAGES=/opt/blade/nuget \
    DOTNET_CLI_HOME=/opt/blade/dotnet-home \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
RUN mkdir -p /opt/blade/dotnet-home \
 && chmod -R a+rX /opt/blade/nuget /opt/blade/dotnet-home \
 && minimax-docx --help >/dev/null

# ---- PocketBase 单文件后端（供 app-dev solution 给生成应用加后端能力）----------
# 数据表 / 账号登录 / 文件存储 / 实时订阅 / admin 后台，一个可执行文件。
# 烘焙进镜像（离线环境不允许运行期下载）；智能体按 app-dev 的 pocketbase skill 使用。
# 多架构 + 固定 SHA256 校验；下载源可用 --build-arg 覆盖为内网镜像。
ARG TARGETARCH
ARG POCKETBASE_VERSION=0.39.7
ARG POCKETBASE_DOWNLOAD_BASE=https://github.com/pocketbase/pocketbase/releases/download
ARG POCKETBASE_SDK_VERSION=0.27.0
ARG POCKETBASE_SDK_SHA256=de8a2656810af9cb95a9a73314a8222f6723dea2845b2c85beb0df638c7f86be
# 各架构 zip 的 SHA256（v0.39.7），构建时校验，防投毒/损坏
ARG POCKETBASE_SHA256_AMD64=0fe09a4e1a8f6e5b53d206c2e6b94a5812febcb43082d66d69bc8ba4d8e8429c
ARG POCKETBASE_SHA256_ARM64=ff6296e90bb5545592c5696e9d591fa4570fbdf31aaec58b51c70ce7d15f581d
RUN set -e; \
    step_start="$(date +%s)"; \
    echo "sandbox build step start: pocketbase $(date -Is)"; \
    arch="${TARGETARCH:-amd64}"; \
    case "$arch" in \
        amd64) expected="${POCKETBASE_SHA256_AMD64}" ;; \
        arm64) expected="${POCKETBASE_SHA256_ARM64}" ;; \
        *) echo "unsupported arch for pocketbase: $arch" >&2; exit 1 ;; \
    esac; \
    url="${POCKETBASE_DOWNLOAD_BASE}/v${POCKETBASE_VERSION}/pocketbase_${POCKETBASE_VERSION}_linux_${arch}.zip"; \
    curl -fsSL "$url" -o /tmp/pocketbase.zip; \
    echo "${expected}  /tmp/pocketbase.zip" | sha256sum -c -; \
    unzip -q -o /tmp/pocketbase.zip pocketbase -d /usr/local/bin; \
    chmod +x /usr/local/bin/pocketbase; \
    rm -f /tmp/pocketbase.zip; \
    pocketbase --version; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: pocketbase $(date -Is) elapsed=$((step_end - step_start))s"

# PocketBase 前端 SDK 固定版本烘焙为本地 npm tarball；应用只从这个制品安装，
# 运行期无需访问 npm registry，也不会因 latest 漂移。
RUN set -e; \
    sdk_dir=/opt/blade/offline-npm; \
    sdk_file="${sdk_dir}/pocketbase-${POCKETBASE_SDK_VERSION}.tgz"; \
    mkdir -p "$sdk_dir" /usr/local/share/licenses/pocketbase-sdk; \
    curl -fsSL \
        "${NPM_CONFIG_REGISTRY%/}/pocketbase/-/pocketbase-${POCKETBASE_SDK_VERSION}.tgz" \
        -o "$sdk_file"; \
    echo "${POCKETBASE_SDK_SHA256}  ${sdk_file}" | sha256sum -c -; \
    tar -xOf "$sdk_file" package/LICENSE.md \
        > /usr/local/share/licenses/pocketbase-sdk/LICENSE.md; \
    chmod -R a+rX "$sdk_dir" /usr/local/share/licenses/pocketbase-sdk

# 网页字体：交付环境断网，应用不能引在线字体，而镜像里那些系统中文字体只服务于
# matplotlib / LibreOffice / 截图这类服务端渲染——它们不会随网页发到最终用户的浏览器。
# 所以另外备一份子集化的 woff2，智能体按 MANIFEST.md 挑一套拷进项目，随应用一起打包。
# 清单和气质说明都在 webfonts.json，改字体只改那个文件。
COPY docker/sandbox-images/default/webfonts.json \
     docker/sandbox-images/default/build_webfonts.py \
     /tmp/webfonts/
RUN set -e; \
    step_start="$(date +%s)"; \
    pip install --no-cache-dir "fonttools[woff]"; \
    python3 /tmp/webfonts/build_webfonts.py /tmp/webfonts/webfonts.json /opt/blade/fonts; \
    rm -rf /tmp/webfonts; \
    chmod -R a+rX /opt/blade/fonts; \
    step_end="$(date +%s)"; \
    echo "sandbox build step done: webfonts $(date -Is) elapsed=$((step_end - step_start))s"

WORKDIR /root

CMD ["sleep", "infinity"]
