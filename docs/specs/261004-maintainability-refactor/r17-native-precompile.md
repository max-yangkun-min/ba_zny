# R17：发布原生预编译共用实现

关联：#3257、BIG #3240、Related to #3147。正式安装升级验收仍独立，不重开 #3143。

## 边界与方案

只提取正式版与 dev 镜像 workflow 重复的 runner 原生预编译块到
`cicd/precompile_native_extensions.sh`。输入为已检出的目标源码目录、
`BUILD_PYTHON`、`CCACHE_DIR`、`GITHUB_WORKSPACE`，通过 `GITHUB_OUTPUT`
输出 `compiled=true/false`。

两个 workflow 的 build job 先从 `github.workflow_sha`（执行中的 workflow
的不可变提交）稀疏检出同一 helper，复制到 `RUNNER_TEMP`，移除临时 checkout，
再按原有 `needs.prepare.outputs.source_ref` 检出目标源码。release event 与
workflow_dispatch 都用实际 workflow 提交，不依赖目标旧分支包含新 helper，
也不从可变 main 获取脚本。目标源码、source SHA 解析与 Docker context 保持原样。

目标源码缺少 `scripts/build_native_extensions.py` 或 CLI 不支持 `--build-dir`
时输出 false 并成功退出，由目标自己的 Docker 编译回退。支持新 CLI 时维持
Cython 3.2.9、setuptools 80.9.0、ccache 500M 上限、归零与详细统计、workspace
外部构建缓存目录。真正编译失败仍失败，不伪装成旧线回退；失败输出 false。
GHCR ccache 的恢复/保存、架构后缀与 registry/buildx cache 留在各 workflow。
不新增通用配置；不改 tag、release、registry、permissions；保留 `cicd/Dockerfile`。

## 配套内部回调证据

父任务已完成的 deployer 配套修复：PR #138，提交 `df9c53a`；8 项 MBP
测试通过。该结果由父任务提供，本切片不重做回调修复、不访问远端机器，
不声称本地 fake-command 测试等同于正式安装/升级/回退验收。

## 验证

默认离线的 `tests/test_native_precompile.py` 用 fake python3/uv/ccache 检查：
缺构建脚本、旧 CLI、help 失败、cache miss 下成功编译、编译失败、统计失败，
以及两个真实 workflow 的 helper bootstrap（源树不包含 helper 也可运行）、
固定 workflow revision、目标 source_ref、source metadata、架构 cache 与输出消费。
路径带空格以验证参数引用；失败/成功输出均仅写一次。

测试输出和临时目录统一置于
`/workspace/shared/blade-refactor-work/test-tmp/r17`。不跑完整 native 559 模块
构建或 `local_check.sh`；没有 publish、tag、release、部署或远端写操作。
