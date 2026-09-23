# 连接程序下载保持原始字节

## 问题

运行时 nginx 的 gzip 会把安装脚本和二进制下载压缩，直接执行或保存的客户端收到 gzip 字节后失败。两个端点均由 Python API 提供，尚未迁移到 Go。

## 方案

在 `/api/daemon/` 设一个窄范围的 nginx location，关闭 nginx gzip，并清除转发给上游的 `Accept-Encoding`，确保服务端也返回原始内容。继续转发到现有 API upstream，不改变安装脚本或下载接口内容。

该 `^~` location 会优先于 Go 的正则路由，因此测试同时守住 Go 生成路由清单中没有 `/api/daemon`；将来迁移 daemon API 时必须重新审视这条路由。

## 验证

静态配置测试检查压缩与路由边界，运行 nginx 本地代理并检查不带 `Accept-Encoding` 的脚本和二进制响应可直接使用。
