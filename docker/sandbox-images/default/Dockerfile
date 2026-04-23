# blade-sandbox:default
# 统一沙盒镜像：Python 3.12 + Bash + Node.js + 数据分析依赖
# 用途：所有 sandbox.type 共用同一镜像，type 仅用于容器池分组

FROM python:3.12-slim

# 变化少的系统依赖放前面，方便在后续调整 Python/Node 依赖时复用缓存。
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
        ffmpeg \
        proj-bin \
        proj-data \
        # WeasyPrint 运行期依赖（HTML/CSS → PDF）
        libpango-1.0-0 \
        libpangoft2-1.0-0 \
        libharfbuzz0b \
        libcairo2 \
        libgdk-pixbuf-2.0-0 \
        shared-mime-info \
        # OpenCV 运行期依赖
        libgl1 \
        libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# 音视频、图像、PDF 处理命令行工具
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        sox \
        libsox-fmt-all \
        mediainfo \
        imagemagick \
        exiftool \
        tesseract-ocr \
        tesseract-ocr-eng \
        tesseract-ocr-chi-sim \
        tesseract-ocr-chi-tra \
        poppler-utils \
        ghostscript \
        qpdf \
        pandoc \
    && rm -rf /var/lib/apt/lists/*

# Office 套件：LibreOffice headless（支持 doc/docx/xls/xlsx/ppt/pptx ↔ PDF 互转）
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        libreoffice \
        libreoffice-l10n-zh-cn \
    && rm -rf /var/lib/apt/lists/*

# 压缩、归档、网络、文本处理等常用命令
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        unzip \
        zip \
        p7zip-full \
        xz-utils \
        unrar \
        rsync \
        openssh-client \
        netcat-openbsd \
        dnsutils \
        iputils-ping \
        net-tools \
        ripgrep \
        fd-find \
        tree \
        less \
        vim-tiny \
        nano \
        ca-certificates \
        gnupg \
        lsb-release \
        apt-utils \
        software-properties-common \
    && rm -rf /var/lib/apt/lists/*

# 构建期依赖和更容易调整的语言运行时单独成层，避免频繁打掉前面的基础层缓存。
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        build-essential \
        libgeos-dev \
        libproj-dev \
        nodejs \
        npm \
    && rm -rf /var/lib/apt/lists/*

# pip 稳定性：增加超时与重试，缓解网络抖动导致的下载失败 / hash mismatch
ENV PIP_DEFAULT_TIMEOUT=120 \
    PIP_RETRIES=5 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
RUN pip install --no-cache-dir --upgrade pip

# 科学计算相关依赖变更频率较低，优先单独缓存。
RUN pip install --no-cache-dir \
    bottleneck \
    cartopy \
    matplotlib \
    numexpr \
    numpy \
    openpyxl \
    pandas \
    patsy \
    pyarrow \
    scikit-learn \
    scipy \
    statsmodels \
    sympy \
    xarray

# 数值加速：numba 依赖 llvmlite（较大），单独成层以便复用缓存。
RUN pip install --no-cache-dir \
    numba

# Office / Excel / CSV
RUN pip install --no-cache-dir \
    csvkit \
    docx2txt \
    mammoth \
    odfpy \
    tabulate \
    xlrd \
    xlsxwriter \
    xlwt

# PDF 处理
RUN pip install --no-cache-dir \
    pdfminer.six \
    pdfplumber \
    pymupdf \
    pypdf \
    weasyprint

# 图像处理
RUN pip install --no-cache-dir \
    imageio \
    imageio-ffmpeg \
    opencv-python-headless

# 常用工具
RUN pip install --no-cache-dir \
    beautifulsoup4 \
    chardet \
    html5lib \
    jinja2 \
    lxml \
    markdown \
    orjson \
    python-dateutil \
    pytz \
    pyyaml \
    regex \
    rich \
    tenacity \
    toml \
    tqdm \
    ujson

# 应用侧常改依赖放后面，尽量不影响前面的重依赖缓存。
RUN pip install --no-cache-dir \
    Pillow \
    emoji \
    httpx \
    langchain \
    langchain-core \
    pillow-heif \
    pydantic \
    python-docx \
    python-pptx \
    reportlab \
    requests

RUN apt-get purge -y build-essential && \
    apt-get autoremove -y && \
    rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace /opt/blade/skills

ENV HOME=/root

WORKDIR /workspace

CMD ["sleep", "infinity"]
