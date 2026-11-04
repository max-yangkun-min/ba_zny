# ORGA 发布

ORGA 与 BA、PA 独立发布，镜像 tag 和产品版本使用 `orga-` 前缀。

## Tag 规范

```text
orga-YYMM.M.N
orga-YYMM.M.N-beta.N
orga-YYMM.M.N-rc.N
```

第一个版本：

```text
orga-2612.0.0-beta.1
```

beta/rc 必须创建为 GitHub Pre-release；正式版创建普通 Release。Tag 只通过 GitHub Release 创建，不手动 push，不覆盖已发布 tag。

## 创建 Release

Tag 必须指向完整 40 位 commit SHA：

```bash
git fetch origin --tags

gh release create orga-2612.0.0-beta.1 \
  --target <40 位 SHA> \
  --prerelease \
  --latest=false \
  --generate-notes
```

正式版去掉 `--prerelease`，并使用中文发布说明文件：

```bash
gh release create orga-YYMM.M.N \
  --target <40 位 SHA> \
  --latest=false \
  --notes-file <release-notes-file>
```

## 发布内容

Release published 后触发 `.github/workflows/orga-image-release.yml`，构建：

- `linux/amd64`
- `linux/arm64`

推送到：

```text
ghcr.io/blade-hq/orgnizational-agent:<tag>
registry.cn-beijing.aliyuncs.com/bladeai/orgnizational-agent:<tag>
```

同时推送架构 tag：

```text
<tag>-amd64
<tag>-arm64
```

最后合并为无架构后缀的部署 tag。不发布 `latest`、`stable`、`beta` 浮动 tag。

## 开发镜像

手动运行 workflow，输入普通分支和架构：

```text
dev-<分支 slug>-<7 位 SHA>
```

Release 固定双架构；开发镜像按输入架构构建。

## 监控

```bash
gh run list --workflow orga-image-release.yml --limit 10
gh run watch <run-id> --exit-status
gh run view <run-id> --log-failed
```

确认 GHCR/ACR 镜像、双架构、OCI revision 与 Release SHA 一致。

## 运行时配置

镜像默认：

```text
OA_HOST=0.0.0.0
OA_PORT=3102
OA_DATA_DIR=/app/data
```

部署时必须提供：

```text
OA_BA_URL
OA_PUBLIC_URL
OA_OAUTH_URL（可选，默认从 OA_BA_URL 推导）
```

数据目录 `/app/data` 必须持久化。镜像不包含 `.env.local`、data 或任何 token。
