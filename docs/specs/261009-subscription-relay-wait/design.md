# 历史补齐不占住全局控制通道

#3435，Related to #3400 / #3301；基线628a99e24。

200人诊断中rooms处理P95 2.97ms，但relay排队627ms；runner订阅处理321ms、排队512ms。relay串行等待冷历史补齐，把一个会话的开销传给所有连接。

| 所有权 | 改动 |
| --- | --- |
| runnerstream会话actor | BeginSubscribe同步入既有有界命令队列，返回完成等待函数；Subscribe组合入队和等待，原调用方行为保留 |
| Gateway输出relay | 按Redis顺序立即入队，既有wg跟踪异步完成回复；其他控制和emit继续执行 |
| 同会话取消/模式变化 | 入队仍同步，后续unsubscribe排在前一subscribe之后；取消/权限/scope继续由actor检查 |
| barrier/evict | 仍在relay处理；room变更和权限检查照旧，barrier确认之前控制命令已提交而非等待历史补齐 |

唯一退出的旧路径是relay同步等待订阅补齐。不新增队列、状态缓存、配置、版本检查或超时，失败回复仍是原ok/data格式。接纳失败同步回复；已接纳等待沿用4秒context及网关关闭取消，加入现有wg统一收尾。

升级仅替换Go网关：既有重启断线重连、P3日志恢复不变，无数据库迁移、镜像可回退。Plugin Host重启/插件在途调用沿用现有生命周期；普通聊天与Plugin Host隔离边界不变。

覆盖：Socket.IO三类宿主通过共享SDK消费同一协议；REST历史及投影未改。Go回归验证阻塞补齐时rooms不被拖住，subscribe→unsubscribe顺序、取消、权限、scope；真实SDK=REST/开放step/双ACK及工具/PPT/隔离；正式容量100→200→300另行记录。
