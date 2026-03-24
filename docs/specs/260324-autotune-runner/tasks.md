# 实施计划

- [ ] 1. 实现 AutotuneEventHandler + CLI 入口
  - 创建 `core/src/blade_agent/core/autotune.py`
  - 实现 `AutotuneEventHandler`（日志写入、流式 delta 累积）
  - 实现 CLI 入口（argparse、Engine 初始化、asyncio.run）
  - 实现 AskUserQuestion 自动回答
  - 实现卡住检测（asyncio 协程 + .stall 文件）
  - 实现覆盖率报告（复用 evaluate.py 逻辑）
  - 支持断点续调（--session + --prompt）
  - _需求：1, 2, 3, 4, 5_

- [ ] 2. 用 qwen3.5-27b 跑 5 轮实战验证
  - [x] 第 1 轮：基线测试 — 52/54=96%，runner 基本功能正常，但覆盖率分母不准（54 vs 113）
  - [ ] 第 2 轮：修复覆盖率计算，纳入未探索 skill 的工具
  - [ ] 第 3-5 轮：继续迭代
  - _需求：6_
