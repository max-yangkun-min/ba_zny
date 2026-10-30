# 隔离 instruction contribution 的局部超时

关联 #3284。多个 instruction contribution 共享一次来源加载；PromptAssembler 对每个 contribution 设置独立超时。直接 await 共享任务会把任一等待者的取消传播给来源，其他等待者随即抛 CancelledError，局部超时意外中断整个装配。

共享等待改为 asyncio.shield：来源仍只加载一次，局部超时由既有 assembler 变成 unavailable；整体取消仍传播给调用者，已开始的共享加载自行收尾并由 shared 保留引用。不新增状态或重试，不改变来源 IO 与预算。

事件握手回归构造一个等待者超时、另一等待者仍共享加载的时序，确认后者得到原结果且加载一次。修复前定向测试稳定抛 CancelledError，修复后连同 instruction 与 child spec 回归验证。
