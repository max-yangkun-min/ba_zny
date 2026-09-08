# browserd 重启后的空闲回收

Related to #2431；Related to #2424。

## 已确认的问题

browserd 重启后，内存中的 `chrome` 句柄为空，但它此前启动的 Chrome 可以继续存活。
`Shutdown()` 已通过归属 PID 文件及 `/proc/<pid>/cmdline` 的 CDP 端口校验找回这类进程；
冻结扫描也已支持重启。空闲回收仍只检查本进程句柄，每轮刷新 `lastBusy` 并跳过，
因此即使观看、录屏及 CDP 连接都已结束，也永远不会触发既有的 10 分钟回收。

离线 Linux 测试用带 CDP 端口参数的独立进程组和临时归属文件模拟重启：
旧判断下超时后 PID 文件仍保留，回归测试失败；修改判断后进入现有 Shutdown 路径。
这证明回收入口遗漏，不证明 #2431 的线上 CPU 样本来自同一原因。

## 修改与边界

空闲回收复用现有 `chromeMightBeRunning()`，与手动 Shutdown 使用相同归属判断。
提取单轮扫描函数，以注入扫描时间而不等待真实的 10 分钟。
保持 30 秒扫描、10 分钟空闲、2 分钟冻结，以及观看、录屏、任何 CDP 连接的豁免。
不修改关闭过程、PID 校验、冻结状态、chrome-cli heartbeat 或长任务租约；
无归属文件的外部浏览器不会进入回收。重启仍由 main 初始化 lastBusy，避免立即回收。

## 覆盖与验证

影响入口只有后台 idleReaper；手动 shutdown、标签冻结和下一次 ensureChrome 沿用现状。
新增测试验证：无归属文件的外部进程保留；有观看端时保留；
观看结束且超过空闲阈值的重启遗留进程进入回收。
复用既有 Shutdown、hibernate、record 测试覆盖关闭、唤醒、录屏与长任务保护。

## 尚未完成的归因

不访问生产环境；PID/容器/实际版本归属、同 PID CPU 时间差、内存和 throttling、
外部 CDP 长连接及正常业务样本仍需现场采集。本改动不关闭整个 #2431，
不新增 watchdog、不改 CPU 配额、不无差别终止 Chrome。
