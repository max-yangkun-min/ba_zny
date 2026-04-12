# blade-sandbox:default
# 基础沙盒镜像：Python 3.12 + Bash + Node.js + 常用 CLI 工具
# 用途：Bash 工具执行、未声明 sandbox.type 的 skill Python tool 执行

FROM python:3.12-slim

RUN sed -i 's/^Components: main$/Components: main contrib/' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    echo "ttf-mscorefonts-installer msttcorefonts/accepted-mscorefonts-eula select true" \
        | debconf-set-selections && \
    apt-get install -y --no-install-recommends \
        bash \
        coreutils \
        curl \
        git \
        jq \
        nodejs \
        npm \
        procps \
        wget \
        # .doc 文件文本提取
        antiword \
        # 字体（中文 + 西文）
        fonts-wqy-microhei \
        fonts-wqy-zenhei \
        fonts-dejavu \
        ttf-mscorefonts-installer \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
    httpx \
    langchain-core \
    pydantic \
    requests

RUN useradd -m -d /home/blade -s /bin/bash -u 1000 blade && \
    mkdir -p /workspace /opt/blade/skills && \
    chown blade:blade /workspace /opt/blade/skills

ENV HOME=/home/blade

USER blade
WORKDIR /workspace

CMD ["sleep", "infinity"]
