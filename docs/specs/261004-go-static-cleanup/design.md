# Go 死代码与定时静态检查（#3270）

需求与候选清单以 #3270 为准，本项不改变投影、路由、运行循环的契约。

## 实现边界

- 删除候选函数、适配类型和未使用字段；保留测试或平台配置仍引用的实现。
- staticcheck 只启用 SA*、S1*、U1000；Windows 不跑 U1000。
- deadcode 逐配置分析，以包名和函数名取交集，只对所有配置均不可达的函数报错；工具或编译失败直接失败。
- ba 覆盖 Linux 默认、acceptance、blade_dev，Darwin 默认，Windows 默认；CLI 覆盖三平台；两个 GUI daemon 覆盖 Linux、Darwin。Windows 不加载测试，因为 CLI 测试使用 Unix 进程 API。
- 每模块提供 make staticlint，只进入 #3263 创建的每周 workflow，不增加 PR job。
- browserd 的 subreaper 注册仅在 Linux 执行，其他平台明确记录不可用。
- 原 ba 后台文件发布和预算锁直接依赖 Unix，导致 Windows 全模块分析无法编译。仅隔离这两处系统调用；Unix 实现保持原样，Windows 返回明确错误，不实现兼容锁或降级发布。
- child_resume 的旧 childTip 跟踪在 appendChildContext 的声明处被覆盖，只删死值，不改 parent 选择。

## 验证

四模块静态检查，临时不可达函数使检查失败，ba 定向测试和 Windows vet，CLI 六个平台交叉编译，browserd Darwin/Linux 编译；运行时回归沿用已有测试，不新增删除证明测试。Linux 进程语义和 GUI daemon 测试由现有 PR CI 验证，本机 macOS 的 /proc、Xvnc、路径别名失败单独记录。

I1/I4/I5 的运行链路不变；I2 无新环境变量或版本校验；I3 分片与基线校验不动；I6 不改 Python；I7 独立 PR，硬前置 #3263，后续 #3272。
