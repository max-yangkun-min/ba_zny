# 旧电脑镜像端口不阻断沙盒复用

## 问题与决定

preview-app 升级到 v2612.0.0-beta.14 后，持久沙盒残留的 9224 映射被 #3503 引入的检查视为拒绝复用条件，导致正常 Bash 调用失败。该映射不影响当前 9225 执行通道，不能作为阻断依据。

移除 Go Prepare 与 Python 持久容器准备路径中的退役端口判断及其专用辅助函数。旧映射既不导致拒绝执行，也不触发容器重建；新容器仍不主动发布电脑镜像端口。用户身份、节点归属、用户目录与应用挂载边界保持现有校验。此次不添加旧服务清理流程、不恢复电脑镜像、不改变 daemon，也不修改用户目录重置语义；共享挂载误删由 #3542 单独跟踪。

## 验证

Go 现有并发准备/复用测试的容器加入旧 9224 映射，验证仍准备成功、只创建一个容器，升级 CLI 时不重建容器或重启健康 daemon。Python 将原拒绝测试改为复用测试，验证运行中的旧端口容器原地返回且未删除、未新建。运行沙盒相关 Go 测试和 Python provider 测试，并检查新增 Python 路径不增加 IO 或 event loop 等待（本次仅移除检查及其端口声明查询）。

本地验证结果：`cd ba && go test ./internal/host/sandbox` 通过；`uv run pytest -q -n 4 --dist loadfile --timeout=30 tests/test_sandbox_docker_provider.py` 为 83 通过、2 跳过；相关文件 `ruff check` 和 `git diff --check` 通过。现场旧容器已被用户重置删除，本次未在 preview-app 部署或执行用户数据操作。
