# 本地沙盒自动选镜像匹配 Docker 平台

关联 #3504。自动晋升本地更高 semver tag 时，同时匹配 Docker daemon 的 Architecture/OSType 与镜像 Architecture/Os；按 Docker 常见别名将 x86_64/aarch64 对应为 amd64/arm64。使用 daemon 平台，不使用 Python 宿主平台，避免远程 Docker 选错。未知/缺失元数据不作为自动候选；平台查询失败只放弃自动晋升，保留用户已配置镜像，不阻断正常配置路径。不主动拉镜像、不尝试模拟运行其他架构，不新增环境变量。

复用共同 resolve_newest_local_sandbox_image，覆盖新建持久容器与休眠升级。创建路径通过既有 _to_thread，reaper 的 local_upgrade_target 通过 docker_to_thread，新增 info RPC 不在 event loop 上执行。空镜像列表无新请求；非空选择最多新增一次 daemon info 请求。已安装 docker-py ImageCollection.list 实现已逐个 get/inspect 镜像，因此直接复用 attrs，不追加逐候选 RPC 或读二进制。

回归覆盖 amd64 缓存更新 arm64、仍选择最高兼容版本、arm64 daemon、不同 OS、缺元数据、平台查询失败及升级回退配置值，并计数平台读取一次。测试默认离线，用 Docker SDK 边界夹具；本机 Docker daemon 不可用，未实际启动混架构容器，不声称完成真实容器/浏览器验收。代码不改变容器挂载、卷或持久数据。
