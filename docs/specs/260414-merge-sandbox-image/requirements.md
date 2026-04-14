# 合并沙盒镜像并迁移至阿里云 CI 构建

## 背景

当前项目维护两个沙盒 Dockerfile（`default`、`python-data`），镜像在本地 `scripts/build_sandbox_images.sh` 构建，用户拉取麻烦、依赖版本漂移。需要：

- 合并两个 Dockerfile 为一个，并补入 `ffmpeg`（注：`cartopy` 已在 python-data 中，合并后自动保留）
- GitHub Actions 在 `docker/sandbox-images/**` 变更时自动构建并推送到阿里云
- 本地运行时通过环境变量 `SANDBOX_IMAGE` 指定镜像，替换原来的 `SANDBOX_IMAGE_PREFIX` + 拼接 sandbox_type 的模式

## 关键决策

### D-01 sandbox_type 字段保留，但消费侧不再用它来选镜像
- Skill frontmatter 里仍可声明 `sandbox.type: xxx`（作为容器池分组、未来差异化占位）
- `DockerSandboxProvider` 所有方法仍接受 `sandbox_type` 参数用于区分容器（同一 session 内不同 skill 可并行，各自容器独立）
- 但**不再用 `{prefix}:{sandbox_type}` 拼接镜像名**，全部从 `SANDBOX_IMAGE` 读完整镜像名

### D-02 环境变量重构：`SANDBOX_IMAGE_PREFIX` → `SANDBOX_IMAGE`
- 旧：`SANDBOX_IMAGE_PREFIX=blade-sandbox`（代码内部拼成 `blade-sandbox:default`）
- 新：`SANDBOX_IMAGE=registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:default-42`（完整镜像名含 tag）
- 默认值：`registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:default-latest`（或某个约定值，见 D-03）
- 不做向后兼容：`SANDBOX_IMAGE_PREFIX` 直接删除

### D-03 阿里云镜像仓库路径
- Registry：`registry.cn-beijing.aliyuncs.com`
- Namespace：`bladeai`（与现有 `blade-agent` 共用）
- Repository：`blade-sandbox`
- Tag 格式：`{sandbox_type_dir}-{github_run_number}`（例：`default-42`、`cuda-42`）
- **Namespace 在阿里云后台开启公开读**，本地 docker pull 无需登录

### D-04 python-data 彻底移除，不做兼容
- 删除 `docker/sandbox-images/python-data/Dockerfile`
- 其 apt + pip 包（build-essential / libgeos-dev / libproj-dev / proj-bin / proj-data + matplotlib / numpy / openpyxl / pandas / scikit-learn / scipy / cartopy / langchain）全部合并到 `default/Dockerfile`
- 额外加入：`ffmpeg`
- 任何历史 skill 的 `sandbox.type: python-data` 声明会继续生效（作为语义标签），但消费侧都用 `SANDBOX_IMAGE` 指向的单一镜像；**不在 registry.py 做别名**（D-01 已说明原因）

### D-05 GitHub Actions workflow
- 新文件：`.github/workflows/sandbox-image-build.yml`
- 触发条件：
  - `push` 到 `main` 且 `docker/sandbox-images/**` 有改动 → build + push
  - `pull_request` 且 `docker/sandbox-images/**` 有改动 → build only（不 push，保证 Dockerfile 可构建）
  - `workflow_dispatch` 手动触发 → build + push
- Matrix 策略：遍历 `docker/sandbox-images/*/Dockerfile`，每个目录一个 job
- Tag：`{dir_name}-${{ github.run_number }}`
- Push 路径：**直接推阿里云**（不必走 GHCR → skopeo；沙盒镜像独立，不需要多 registry 冗余）
- Secrets：复用 `ALIYUN_REGISTRY_USERNAME` / `ALIYUN_REGISTRY_PASSWORD`（image-build.yml 已用）

### D-06 保留 `scripts/build_sandbox_images.sh` 作为本地兜底
- Dockerfile 改动但还没 push 时，本地能验证构建
- 脚本内部改为：读 `SANDBOX_IMAGE` 环境变量，docker build + local tag；无 `SANDBOX_IMAGE` 时 fallback 到 `blade-sandbox:{dir_name}` 本地名
- 本地构建产生的镜像用户自己改 `.env` 指向即可

### D-07 .env.example 更新
- 删除 `SANDBOX_IMAGE_PREFIX` 行
- 新增 `SANDBOX_IMAGE` 示例：
  ```
  # 完整沙盒镜像名（含 tag）。默认使用阿里云发布的最新稳定版。
  # SANDBOX_IMAGE=registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:default-{run_number}
  ```
- 推荐本地开发者按需固定 tag

### D-08 测试覆盖
- 改 `tests/test_sandbox_engine.py` / `test_sandbox_docker_integration.py` 里 `SANDBOX_IMAGE_PREFIX` 相关断言
- 新增一个小单测验证 `SANDBOX_IMAGE` 配置被正确读出并传递到 `DockerSandboxProvider`

## 验收标准

1. `docker/sandbox-images/` 只剩 `default/Dockerfile` 一个目录（外加未来可能添加的其他 type）
2. `default/Dockerfile` 包含 cartopy + ffmpeg + 原 python-data 全部依赖
3. `SANDBOX_IMAGE_PREFIX` 在整仓（代码、env、文档、脚本）被 `SANDBOX_IMAGE` 替换
4. `.github/workflows/sandbox-image-build.yml` 存在且在沙盒目录改动时触发，PR 仅构建 main 推送阿里云
5. `SANDBOX_IMAGE=registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:default-N`（N 是任何已发布 run_number），重启 server 后沙盒能正常起容器、跑 Bash、装依赖
6. Lint + pytest + 现有 sandbox 相关测试通过
