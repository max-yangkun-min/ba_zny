# 前台 daemon 执行目标隔离（#2454 / #2427 B）

## 问题与复现

`execute_command` 和 `execute_stream` 接收 sandbox_type，但此前都不把它交给 daemon 分支。
`_maybe_get_daemon_client()` 无 container 参数时固定确保 default 容器；当前 daemon socket 路径忽略 container_id，不能据传入其它 container 就保证连接到指定目标。
技能执行链 `execution/local.py` 从 `_sandbox_type` 注入读取目标并传到底层，因此非 default 不是不可达输入。
回归用不同输出的 daemon/Docker 替身驱动两个真实公开入口，修前 special 两种入口均错误返回 default 输出。

## 最小方案

把 sandbox_type 传入统一 `_execute_with_daemon` 边界，只有 default 允许取得常驻 daemon。
非 default 不探测或启动 default daemon，直接保持原 Docker 分支及指定目标、cwd、timeout、env。
默认容器的 daemon-first、失败不重放、输出/取消逻辑不变。

## 验证与范围

四种路由组合（command/stream × default/special）验证输出和运输调用记录；现有 daemon 错误不重放与执行生命周期用例继续回归。
不启用默认 daemon flag，不迁移非默认容器 daemon，不新增协议协商或 socket 布局，不修改后台/文件/浏览器管理路径，不宣称 #2427 全部完成。
