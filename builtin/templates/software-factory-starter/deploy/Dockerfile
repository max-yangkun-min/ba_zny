FROM __SANDBOX_IMAGE__
WORKDIR /app
COPY . .
RUN chmod +x deploy/entrypoint.sh
EXPOSE 8090
ENTRYPOINT ["deploy/entrypoint.sh"]
