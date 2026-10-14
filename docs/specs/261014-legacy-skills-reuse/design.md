# 旧技能目录不阻断 Go 沙盒执行

## 问题与边界

#3547：runner 的冷准备从 Python `runner_sandbox_spec` 收到 `/root/.agents/skills` 只读挂载声明。Go `Prepare` 拒绝缺失的挂载，导致仅技能仍存放在用户 HOME 内的旧持久容器无法执行 Bash；Python 则识别 `is_legacy_copy_only_skills`，运行中继续复用，停止后迁移。

本次只统一这一个已存在布局的处理。身份、节点、HOME、其他共享挂载及撤销应用挂载检查保持不变；已有技能挂载的来源/读写模式漂移仍拒绝，不把它等同于缺失挂载。不改变临时容器、daemon、提示词、SDK 或发布配置，不增加配置开关。

## 实现与时序

Go 先完成全部身份与挂载校验，仅记录持久容器缺少技能挂载这一差异。运行中（包括 paused 状态）继续现有准备路径，不删除、不重建。停止后在已有用户跨进程生命周期锁内非 force 删除旧容器，不删除 volume，再用原 spec 和同一 HOME bind/volume 创建容器并继续启动；没有个人目录清理。若容器在删除前被外部启动，Docker 的默认非 force 删除返回错误，避免杀活跃任务。若创建失败，下次准备走现有缺失容器创建路径。

所有 REST/Socket 触发的工具执行都汇入 `runner/execution/lazy.go` 调用 Go `Prepare`，Python 浏览器/环境准备维持原行为，无需新增 Python 热路径逻辑。历史与流式事件协议不变。

## 验收

准备路径回归覆盖运行中/paused 的缺失技能挂载、停止后迁移、技能来源/模式漂移、同时 HOME/其他挂载漂移、临时容器和撤销应用挂载，以及删除时 Docker 拒绝迁移的情况。停止迁移核对 DELETE 不带 force/volume 参数、创建沿用 HOME source、个人文件保留。运行相关 Go 包测试，Python 无改动。

验证结果：`cd ba && go test ./internal/host/sandbox ./internal/runner/execution` 通过。12 个准备路径组合覆盖 bind/命名 volume、运行中/paused、停止迁移、其他挂载差异及 Docker 拒绝删除。另用本地已有 `python:3.12-bookworm` 镜像和独立临时 HOME 做真实 Docker 冒烟：运行中 container ID 保持不变；停止后 ID 改变且出现只读技能挂载；原 HOME 的个人文件内容未变。临时容器与验证文件均已清理，未操作 preview-app。
