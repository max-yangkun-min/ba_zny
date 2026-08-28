FROM __SANDBOX_IMAGE__
WORKDIR /app
COPY . .
RUN chmod +x deploy/entrypoint.sh
# PocketBase 单容器：同时托管 pb_public 前端产物和 API，天然同源
EXPOSE 8090
ENTRYPOINT ["deploy/entrypoint.sh"]
