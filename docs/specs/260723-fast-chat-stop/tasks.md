# 实施计划

- [x] 1. 添加取消回归测试
  - 覆盖 Docker attach 取消后进程组终止
  - 覆盖本机前台命令取消后子进程终止
  - 覆盖 daemon 主动取消
  - _需求：1、2、3_

- [x] 2. 实现 Docker 前台进程组生命周期
  - 为前台执行生成 execution ID
  - 复用 wrapper 建立和记录 PGID
  - 取消时 TERM 后 KILL
  - 缩短输出消费线程清理等待
  - _需求：1、2、3_

- [x] 3. 实现本机和 daemon 取消
  - 本机命令创建独立进程组并在取消时终止
  - daemon 增加 execution ID、运行注册表和 cancel RPC
  - 远程 daemon 支持并发控制请求
  - _需求：1、3_

- [x] 4. 验证停止事件链路
  - 保持最终 raw batch 与 chat:end 的顺序
  - 验证停止清理不阻塞 UI 终态
  - _需求：2_

- [ ] 5. 全量验证与交付
  - 运行 Python、Go 和 Web 检查
  - 硬审当前 diff
  - 创建 PR 并持续处理 Codex Review
  - _需求：1、2、3_
