# blade-sandbox:python-data
# 数据分析沙盒镜像：在 default 基础上预装数据科学常用包
# 用途：声明 sandbox.type: python-data 的 skill

FROM blade-sandbox:default

USER root
RUN pip install --no-cache-dir \
    matplotlib \
    numpy \
    openpyxl \
    pandas \
    scikit-learn \
    scipy
USER blade
