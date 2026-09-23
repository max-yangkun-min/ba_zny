# 手动升级保留用户目录（#2925）

## 问题与边界

手动升级过去复用“显式重置”路径，删除默认持久沙盒容器时也删除了 `blade-home-<user>` named volume。没有 Blade OS 用户目录 bind 的部署把 HOME 放在这个 volume，因而升级会清空个人文件。显式重置仍应保持现有的清除语义。

## 实现

升级在既有用户生命周期锁内停掉相关会话，然后重建用户的全部持久沙盒类型。复用 `restart_user_computer(recreate=True, sandbox_type=None)` 的容器移除路径，不调用会删除 HOME volume 的 `reset_user_computer`。绑定的宿主目录和 named volume 都原样留存；下次启动沿既有创建路径使用新镜像并重新挂载。传入已有锁以避免重入死锁；读取旧镜像版本的 Docker 调用也在线程中执行，不阻塞 Python event loop。

升级前检查所有持久容器的 `/root` 挂载方式。bind 与 named volume 混用、HOME 挂载来源未知、或 Blade OS 已有权威目录却仍挂旧卷时拒绝升级，保留原容器。旧 named volume 部署在 server 私有工作区写入每用户的持久标记；Engine 的平台 provider 与正常会话 provider 都按该标记继续使用 named volume，重启进程后也不会切到本地 fallback bind。平台 provider 的宿主工作区根目录固定在该用户自己的 `智能助手工作空间/.warmup`，避免 named volume 模式下把共享 `users/` 目录挂入沙盒。已构建 provider 在使用容器前以及实际执行 Docker create 前重新核对标记；标记写入与 Docker create 共用每用户的文件锁，跨 worker 的旧 provider 若仍持 bind 策略会明确失败，不会在升级后重建 bind 容器。显式重置从删除容器和卷直到清除标记、工作区清理完成也持有同一把锁，避免另一 worker 在重置中重建旧挂载。若之后登记了 Blade OS 权威主目录而标记仍在，provider 也明确拒绝启动。标记文件名是用户 ID 的 SHA-256，不暴露用户标识。普通 bind 部署不写标记，也不改变其挂载来源。

版本检查与设置页可升级状态都按用户全部持久沙盒类型读取最旧镜像版本；只有非默认类型的用户也可升级。

`UpgradeResult.removed_volume` 保持原字段，升级成功时为 `false`。显式重置接口和行为不变。

## 验证

- 单元回归：升级移除默认及非默认持久容器，但完全不查询或删除 HOME volume；Engine 保留卷挂载策略，状态查询覆盖非默认类型。
- 本地 Docker：分别用 bind 和 named volume 创建旧版本容器，在 HOME 写文件，升级后新容器重用挂载并读到原文件；2 个用例通过。显式重置仍由原路径处理。
- 相关沙盒和 Engine 用例分别通过 4 个、5 个；Ruff 检查通过。
