# Codex 设计审查结论

审查时间：2026-05-27
审查范围：requirements.md + design.md（初版）+ 相关源代码

## 🔴 严重问题（已修）

### R-01 并发锁不足（原 §3.3）

**问题**：原设计只在 module 级加 `_persistent_container_locks`，但 `_containers` / `_container_locks` 仍是 provider 实例状态。多 server 实例或进程并发时仍可能 `get NotFound → run` 竞态，靠 Docker name 冲突兜底会变成 500。

**修复**：
- 锁顺序固定：全局锁 → 实例状态 → Docker API
- 加 Docker name 冲突重试：捕获 `APIError Conflict` 后重新 `containers.get(name)`，最多 3 次
- reset / reap 不能反向拿锁

落地位置：design.md §3.3 重写

### R-02 持久容器引用计数缺失（原 §3.7 / §3.8）

**问题**：同一用户多个 session 同时活跃时，仅靠"心跳时间戳"无法判断容器是否仍被引用。任一 session 结束更新心跳，会被误认为还活跃；反之 reap 看心跳过期就停容器，正在用的 session 会被打断。

**修复**：引入"活跃租约"概念
- 容器 label `blade.active_leases` 维护引用计数
- `_acquire_lease` / `_release_lease` 在 ensure / stop 时维护
- reap 判定改为 `active_leases == 0 AND idle > 1800` → stop
- 进程内租约，重启时由 session_index 中 status=active 的持久 session 还原

落地位置：design.md §3.7 重写、§3.8 调整 reap 判定

### R-03 SDK 来源识别基础不可靠（原 §5.1）—— **方案后续简化，已废弃**

Codex 提出原方案靠 cookie / origin 判定不可靠，建议改为 `auth_type`。

但用户进一步反馈：**根本不需要服务端做来源判定**。改用更简单的方案：
- SDK（`@blade-hq/agent-kit`）的 TS / Python `createSession` 类型签名**不暴露** `is_persistent` 字段
- server 端字段默认 `False`，未传即视为临时模式
- 第三方接入方在编译期 / 类型检查阶段就拿不到这个开关

R-03 原修复（改 `auth_type` + 路由判定 + ignored 响应头）全部废弃。

落地位置：design.md §5.1 已重写为极简方案；tasks.md T3 不再涉及 auth_setup 改动

## 🟡 建议问题（已修）

### R-04 reset 清理顺序与失败语义（原 §3.9）

**问题**：volume rm 必须在所有引用容器 rm 成功后做；漏掉一个容器会让 volume.remove 失败但接口返回假成功。

**修复**：
- 双重定位引用容器：label 列 + volume inspect Mounts 并集
- 严格顺序：全部容器 remove(force=True) → 再 volume.remove(force=True)
- 任一步失败返回 `ResetResult(success=False, ...)`，API 返回 409

落地位置：design.md §3.9 重写

### R-05 schema 迁移涉及点列举不全（原 §2.1）

**问题**：原文档只提 `_ensure_column`，但现有代码用固定 tuple 解包（`index.py:84-88`, `654-726`），漏掉 `_SELECT_COLUMNS` / `_row_to_info` / `create()` INSERT 任一处都会直接崩。

**修复**：design.md §2.1 列全部 7 个改动点，明确禁止双 schema

## 🟢 可选优化（已纳入）

### R-06 cpu_shares 不是硬上限 + storage_opt 支持预检

**问题**：cpu_shares 在 5 闲置 + 1 爆 CPU 时单容器仍可吃满。storage_opt 在不同 driver / backing fs 行为不一。

**修复**：design.md §7 加启动预检脚本（NCPU / MemTotal / Driver / Backing Filesystem），不支持时 warning + 软约束降级

## 总评

设计骨架方向正确（容器粒度从 session 改为 user × type 单例、label 分流回收、named volume 持久 HOME），但有两类需要补强：
1. **并发安全**：单 server 进程简化前提下也要做基础 retry 和锁顺序约束（已加）
2. **多 session 共享容器的引用语义**：原方案没考虑，已加租约机制（已加）

修订后的 design.md 可以进入 tasks 拆分。
