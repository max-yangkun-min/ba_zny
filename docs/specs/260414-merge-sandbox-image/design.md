# 设计

## 架构变化

```
┌────────────────────────────────────────────┐
│ 旧架构                                      │
│                                             │
│  SANDBOX_IMAGE_PREFIX=blade-sandbox         │
│     ↓                                       │
│  {prefix}:{sandbox_type}                    │
│     ↓                                       │
│  本地 docker build 双镜像：                 │
│   - blade-sandbox:default                   │
│   - blade-sandbox:python-data               │
└────────────────────────────────────────────┘

┌────────────────────────────────────────────┐
│ 新架构                                      │
│                                             │
│  SANDBOX_IMAGE=registry.../blade-sandbox    │
│                :default-42                  │
│     ↓ 完整镜像名直接使用                     │
│  DockerSandboxProvider.image = SANDBOX_IMAGE│
│  （忽略 sandbox_type 对镜像的影响；         │
│    sandbox_type 仅用于容器池分组）           │
│                                             │
│  GitHub Actions (sandbox-image-build.yml):  │
│   - 触发：docker/sandbox-images/** 改动     │
│   - matrix 按目录                           │
│   - tag = {dir}-{run_number}                │
│   - 推送阿里云 registry.cn-beijing.../      │
│     bladeai/blade-sandbox                   │
└────────────────────────────────────────────┘
```

## 文件清单

### 新增
| 文件 | 作用 |
|------|------|
| `.github/workflows/sandbox-image-build.yml` | matrix 构建沙盒镜像并推阿里云 |
| `docs/specs/260414-merge-sandbox-image/requirements.md` | 本功能的需求文档（已存在） |
| `docs/specs/260414-merge-sandbox-image/design.md` | 本文档 |

### 修改
| 文件 | 修改要点 |
|------|---------|
| `docker/sandbox-images/default/Dockerfile` | 合并 python-data 所有 apt + pip 依赖，加入 ffmpeg |
| `host/src/blade_agent/host/llm/config.py` | `sandbox_image_prefix` 字段改为 `sandbox_image`，默认值改为完整阿里云镜像名 |
| `host/src/blade_agent/host/sandbox/docker.py` | `SandboxConfig.image_prefix` → `image`；`DockerSandboxProvider.__init__` 参数改名；`_create_container` 里 image 直接使用 `self._image`，不再拼 `sandbox_type` |
| `host/src/blade_agent/host/engine.py` | 构造 `DockerSandboxProvider` 时传 `image=self._config.sandbox_image`；`reap_sandbox_orphans` 传 `SandboxConfig(image=...)` |
| `host/src/blade_agent/host/sandbox/__init__.py` | 若 export 了 `SandboxConfig.image_prefix` 相关别名，同步更新 |
| `scripts/build_sandbox_images.sh` | 读 `SANDBOX_IMAGE` env；无则 fallback 到 `blade-sandbox:{dir}` |
| `.env.example` | 删 `SANDBOX_IMAGE_PREFIX`，加 `SANDBOX_IMAGE` 注释示例 |
| `tests/test_sandbox_docker_integration.py` | 调用 `DockerSandboxProvider(image=...)` 取代 `image_prefix=...` |
| `tests/test_sandbox_engine.py` | 同上 |
| `tests/test_sandbox_docker_proxy.py` | 同上 |
| `CLAUDE.md`（若提到 SANDBOX_IMAGE_PREFIX） | 搜一下更新 |

### 删除
| 文件 | 原因 |
|------|------|
| `docker/sandbox-images/python-data/Dockerfile` | 并入 default |
| `docker/sandbox-images/python-data/` 空目录 | 清理 |

## 关键决策映射

| 需求决策 | 实现位置 |
|---------|---------|
| D-01 保留 sandbox_type 作容器池分组 | `DockerSandboxProvider` 签名不变，仅内部镜像解析改 |
| D-02 SANDBOX_IMAGE 单一环境变量 | `config.py::HostConfig.sandbox_image` |
| D-03 阿里云路径 + tag 格式 | workflow yml + `.env.example` 默认值 |
| D-04 python-data 彻底移除 | 删 Dockerfile，合并内容到 default |
| D-05 workflow 触发 + matrix | `.github/workflows/sandbox-image-build.yml` |
| D-06 保留本地脚本 | `scripts/build_sandbox_images.sh` 简化 |
| D-07 .env.example 更新 | 对应行改写 |
| D-08 测试覆盖 | 已有集成测试按新签名调整 + 新增 config 读取小单测 |

## 实现细节要点

### 1. `default/Dockerfile` 合并规则
- Base：`python:3.12-slim`
- apt 包（去重并集）：
  `bash, coreutils, curl, git, jq, nodejs, npm, procps, wget, antiword, fonts-wqy-microhei, fonts-wqy-zenhei, fonts-dejavu, ttf-mscorefonts-installer, build-essential, libgeos-dev, libproj-dev, proj-bin, proj-data, ffmpeg`
- pip 包（去重并集）：
  `httpx, langchain, langchain-core, pydantic, requests, cartopy, matplotlib, numpy, openpyxl, pandas, scikit-learn, scipy`
- 构建完成后 `apt-get purge -y build-essential && apt-get autoremove -y`（保留 python-data 原来的清理步骤）
- 用户 `blade` (uid=1000)、workdir `/workspace`、HOME `/home/blade` 保持不变

### 2. `DockerSandboxProvider` 接口调整
```python
# 旧
DockerSandboxProvider(root, image_prefix="blade-sandbox", ...)
# 拼接：f"{self._image_prefix}:{sandbox_type}"

# 新
DockerSandboxProvider(root, image="registry.../blade-sandbox:default-42", ...)
# 直接使用：self._image
```

`sandbox_type` 参数保留在 `execute` / `execute_stream` / `install_requirements` / `_ensure_container` 签名中，仍作为**容器池的 key**（不同 type 独立容器，避免依赖冲突）。镜像对所有 type 都是同一个。

### 3. Workflow yml 结构
```yaml
name: sandbox-image-build

on:
  push:
    branches: [main]
    paths: ['docker/sandbox-images/**']
  pull_request:
    paths: ['docker/sandbox-images/**']
  workflow_dispatch:

jobs:
  discover:
    # 用 find / ls 输出 matrix list
    outputs: { types: <json array of dir names> }

  build:
    needs: discover
    strategy:
      matrix:
        type: ${{ fromJson(needs.discover.outputs.types) }}
    steps:
      - checkout
      - login aliyun（仅 push/dispatch，PR 跳过）
      - docker buildx build
        - context: docker/sandbox-images/${{ matrix.type }}
        - tag: registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:${{ matrix.type }}-${{ github.run_number }}
        - push: ${{ github.event_name != 'pull_request' }}
```

触发条件不含"sandbox 代码改动"（用户在问题 4 只选了前 3 项）。

### 4. 本地脚本 `build_sandbox_images.sh` 简化
```bash
# 如果 SANDBOX_IMAGE 指定，用它作为 default 目录的输出 tag
# 否则 fallback 到 blade-sandbox:{dir_name}（本地调试）
TAG="${SANDBOX_IMAGE:-blade-sandbox:${dir_name}}"
docker build -t "$TAG" "$IMAGES_DIR/$dir_name"
```

用户如果跑 `./scripts/build_sandbox_images.sh default`，默认打 `blade-sandbox:default` 本地 tag；配 env 则打自定义 tag。

### 5. 测试调整
所有 `DockerSandboxProvider(image_prefix=...)` 调用点统一改成 `DockerSandboxProvider(image=...)`。`SandboxConfig(image_prefix=...)` 同步改 `SandboxConfig(image=...)`。

新增单测位置（可放入 `tests/test_sandbox_engine.py` 末尾）：验证从 env `SANDBOX_IMAGE` 读出的值被传到 DockerSandboxProvider。

## 风险与假设

- **风险 1：阿里云公开读未开**。第一次推送后 user 需要在阿里云后台把 `bladeai/blade-sandbox` 仓库设为公开读。
- **风险 2：`workflow dispatch` 首次构建的 run_number 可能不连续**。用户需在 .env 里手填第一个 tag。
- **风险 3：镜像体积增大**。合并后 default 镜像会吃原 python-data 的体量（~1GB）。所有 skill 都要拉这份，但拉一次缓存后后续没影响。
- **假设**：Skill frontmatter 里现存的 `sandbox.type: python-data` 字段继续保留但不影响镜像选择。不批量改历史 skill。

## 验证命令

```bash
# Python
uv run ruff check core/src/ tui/src/ server/src/ host/src/ tests/
uv run pytest tests/test_sandbox_engine.py tests/test_sandbox_docker_proxy.py tests/test_sandbox_local.py

# Lint workflow
# （无 local action 检查；CI 自身会验证语法）

# 手动：
# 1. 修改 Dockerfile，提 PR，观察 workflow 触发、构建成功、不 push
# 2. 合并 PR 后观察 workflow 推送到阿里云
# 3. 本地 docker pull registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:default-N
# 4. 设 SANDBOX_IMAGE=..., 启动 server, 跑带 Bash 的 skill 验证端到端
```
