# blade-sandbox:default
# 统一沙盒镜像：Python 3.12 + Bash + Node.js + 全套办公/科学/影音/服务依赖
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
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG UV_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
ARG PYTHON_INDEX_TRUSTED_HOST=

FROM ${PYTHON_IMAGE}

ARG APT_MIRROR
ARG UV_INDEX_URL
ARG PYTHON_INDEX_TRUSTED_HOST

# pip 稳定性：增加超时与重试,缓解网络抖动导致的下载失败 / hash mismatch
# 超时调大到 600s：内网 Nexus 代理回源大 wheel(如 nvidia-nccl-cu12 约 400MB)较慢,
# 120s 读超时不够,会在大包上反复 ReadTimeout 直至构建失败
ENV PIP_DEFAULT_TIMEOUT=600 \
    PIP_RETRIES=5 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_INDEX_URL=${UV_INDEX_URL} \
    PIP_TRUSTED_HOST=${PYTHON_INDEX_TRUSTED_HOST}

# ---- 系统软件包 ----------------------------------------------------------
# 一次装齐,接受 ttf-mscorefonts EULA。`grep -v` 过滤掉注释/空行。
COPY apt-packages.txt /tmp/apt-packages.txt
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources && \
    sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    echo "ttf-mscorefonts-installer msttcorefonts/accepted-mscorefonts-eula select true" \
        | debconf-set-selections && \
    grep -vE '^\s*(#|$)' /tmp/apt-packages.txt | xargs apt-get install -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists/* /tmp/apt-packages.txt

RUN pip install --no-cache-dir --upgrade pip

# ---- Python 依赖（按域分层,缓存友好）----------------------------------
# 1) 科学计算（变化最少,放最前）
COPY requirements-sci.txt /tmp/requirements-sci.txt
RUN pip install --no-cache-dir -r /tmp/requirements-sci.txt && rm /tmp/requirements-sci.txt

# 2) 办公文档
COPY requirements-office.txt /tmp/requirements-office.txt
RUN pip install --no-cache-dir -r /tmp/requirements-office.txt && rm /tmp/requirements-office.txt

# 3) 影音 / 图像
COPY requirements-media.txt /tmp/requirements-media.txt
RUN pip install --no-cache-dir -r /tmp/requirements-media.txt && rm /tmp/requirements-media.txt

# 4) Web 服务（中等变化频率）
COPY requirements-web.txt /tmp/requirements-web.txt
RUN pip install --no-cache-dir -r /tmp/requirements-web.txt && rm /tmp/requirements-web.txt

# 5) AI / NLP / 向量库（变化最频繁,放最后）
COPY requirements-ai.txt /tmp/requirements-ai.txt
RUN pip install --no-cache-dir -r /tmp/requirements-ai.txt && rm /tmp/requirements-ai.txt

# ---- 清掉构建期依赖,缩小镜像 -------------------------------------------
RUN apt-get purge -y build-essential && \
    apt-get autoremove -y && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace /opt/blade/skills

ENV HOME=/root

WORKDIR /workspace

CMD ["sleep", "infinity"]
