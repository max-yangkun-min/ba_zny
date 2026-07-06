# 鉴权验证缓存设计

## 简介

为 `get_auth().verify(token)` 与 `get_auth().provision(claims)` 增加进程内短期缓存，降低高并发下对 blade-oauth 的重复请求压力，并避免大量相同 token 在短时间内反复触发远端鉴权。

## 目标

- 降低同一 token 高频访问时的远端 verify/provision 调用次数
- 避免“每个请求都串行走 oauth”导致的额外延迟和放大效应
- 在缓存过期时避免惊群，只允许单个请求回源刷新
- 保持实现简单，限定在 `server` 进程内，不引入外部缓存依赖

## 设计方案

### 1. 两段式 TTL

缓存使用两个时间窗口：

- `fresh` 窗口：默认 60 秒
  - 直接返回缓存，不访问 oauth
- `stale` 窗口：默认总长 120 秒
  - 继续返回旧值
  - 同时触发一次后台刷新
- 超过 `stale` 窗口：
  - 视为硬过期
  - 当前请求等待刷新完成后再继续

这相当于 stale-while-revalidate：

1. 0-60 秒：纯命中
2. 60-120 秒：命中旧值 + 异步刷新
3. 120 秒后：阻塞等待单飞刷新

### 2. 单飞刷新

针对每个 token 维护一个 `inflight` 刷新任务：

- 若已有刷新任务在执行，后续请求复用该任务
- 不再为同一个 token 并发发起多个 verify/provision 请求
- stale 窗口内只会有一个后台刷新任务

这样可以把“乐观锁”的竞争范围缩小到很短的字典读写区间，不把远端网络调用放进锁里。

### 3. 进程内缓存结构

缓存条目保存：

- `user`
- `claims`
- `fresh_until`
- `stale_until`

同时维护：

- `cache[token] -> entry`
- `inflight[token] -> asyncio.Task`

锁只用于保护这两个字典的短时间读写，不包裹网络请求。

### 4. 可配置项

通过环境变量调整行为：

- `BLADE_AUTH_VERIFY_CACHE_FRESH_TTL_SECS`
  - fresh 窗口秒数，默认 `60`
- `BLADE_AUTH_VERIFY_CACHE_STALE_TTL_SECS`
  - stale 总窗口秒数，默认 `120`
- `BLADE_AUTH_VERIFY_CACHE_MAX_ENTRIES`
  - 最大缓存条目数，默认 `8192`

要求：

- `stale` 不小于 `fresh`
- 条目数超限时优先清理已硬过期条目，再按最早过期条目裁剪

## 调用点

统一通过 `verify_and_provision_cached(token)` 进入缓存逻辑，当前覆盖：

- API key 中间件的 v3 token 校验
- Socket.IO 连接鉴权中的 token 校验

这样可以确保 HTTP 和 Socket 路径复用同一套缓存策略。

## 并发与一致性

- 该缓存是“单进程内一致”，不保证多 worker / 多实例共享
- 对当前压测与本地单实例部署场景已经足够
- 若未来切换到多 worker 或多实例，可再评估 Redis 等跨进程缓存

## 风险与权衡

- 在 stale 窗口内，短时间内可能继续使用旧的用户信息
- 这是有意的延迟一致性换性能策略
- 由于窗口较短，且数据主要用于鉴权后本地 provision，风险可控

## 测试建议

- 单元测试 fresh / stale / hard-expire 三种路径
- 验证同一 token 并发访问时只产生一次远端刷新
- 验证刷新失败时 stale 命中仍可继续返回旧值，直到 hard-expire
- 压测中观察 oauth 请求量、401/超时比例、会话建立耗时变化
