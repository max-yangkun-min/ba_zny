#!/bin/sh
set -e

# 管理端（/_/、_superusers）跟业务 API 同端口对外，这台平台上没有反代帮忙拦截——
# 用一个容器启动时随机生成的高强度密码顶上，绝不写死、绝不打日志、绝不发给最终
# 用户，纯粹是为了不让任何人抢在真正的使用者之前，用 PocketBase 首次启动的
# "认领超管账号"界面把这个应用的管理权限占为己有。
PASSWORD="$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')"
pocketbase superuser upsert admin@example.com "$PASSWORD" --dir=/app/pb_data

exec pocketbase serve --http=0.0.0.0:8090 --publicDir=/app/pb_public --indexFallback --dir=/app/pb_data --migrationsDir=/app/pb_migrations
