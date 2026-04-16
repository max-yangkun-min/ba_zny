# blade-sandbox:default
# 统一沙盒镜像：Python 3.12 + Bash + Node.js + 数据分析依赖
# 用途：所有 sandbox.type 共用同一镜像，type 仅用于容器池分组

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
        fonts-noto-cjk \
        fonts-wqy-microhei \
        fonts-wqy-zenhei \
        fonts-dejavu \
        ttf-mscorefonts-installer \
        build-essential \
        ffmpeg \
        libgeos-dev \
        libproj-dev \
        proj-bin \
        proj-data \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
    cartopy \
    httpx \
    langchain \
    langchain-core \
    matplotlib \
    numpy \
    openpyxl \
    pandas \
    pydantic \
    python-docx \
    python-pptx \
    reportlab \
    requests \
    scikit-learn \
    scipy

RUN apt-get purge -y build-essential && \
    apt-get autoremove -y && \
    rm -rf /var/lib/apt/lists/*

RUN useradd -m -d /home/blade -s /bin/bash -u 1000 blade && \
    mkdir -p /workspace /opt/blade/skills && \
    chown blade:blade /workspace /opt/blade/skills

ENV HOME=/home/blade

USER blade
WORKDIR /workspace

CMD ["sleep", "infinity"]
