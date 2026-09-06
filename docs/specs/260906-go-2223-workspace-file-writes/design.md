# 工作区文件写接口设计

## 背景与范围

本设计对应父 issue [#2201](https://github.com/blade-hq/blade-agent/issues/2201) 的阶段 1-16（#2223），覆盖工作区文件的上传、保存、删除、重命名、复制和分享六个写操作。实现位于 Go `ba` 模块，路由注册和 Python 到 Go 的切流由后续 issue 负责。本 PR 不实现 `import` / `preview-import`，也不实现 daemon 的具体 RPC transport。

目标是不改变既有 Python 接口的用户可见语义，同时把路径边界、原子发布和失败回滚落实到两个运行时：本地工作区和桌面 daemon 工作区。

## 架构概览

```mermaid
flowchart LR
    C[HTTP 客户端] --> A[鉴权与会话归属]
    A --> H[Go 写接口 Handler]
    H --> D{daemon 会话?}
    D -- 否 --> R[Resolver + pinned root]
    R --> U[Unix *at / Windows 句柄相对操作]
    D -- 是 --> M[DaemonMutationDelegate]
    M --> X[daemon 自己的路径校验与文件系统]
```

Handler 只负责协议解析、鉴权、结果映射和运行时选择。`Resolver` 负责本地根目录快照及路径解析；平台实现负责不跟随符号链接/reparse point、临时 staging 和原子发布。daemon 分支只传递用户可见的相对路径和流，不在 server 本机重新解析 daemon 路径。

## 接口与兼容契约

| 操作 | Go handler | 成功结果 | 失败/兼容约束 |
| --- | --- | --- | --- |
| 保存 | `PUT .../files/{path}` | `{"success":true}` | 缺失 `content` 等同空字符串；显式 `null`、数字等非字符串返回 422；覆盖发布原子化 |
| 删除 | `DELETE .../files/{path}` | `{"deleted":true}` | 禁止删除工作区根；不存在和类型错误沿用 resolver 错误映射 |
| 重命名 | `POST .../rename` | `{"path":...}` | 仅允许单一新名称；目标已存在返回 409；不覆盖目标 |
| 复制 | `POST .../copy` | `{"path":...}` | 生成 `_copy` 后缀候选；完整复制成功后才发布 |
| 分享 | `POST .../share-file` | `{"path":...,"target":...}` | `.share` 目录和目标通过 staging 发布；失败不删除既有目标 |
| 上传 | `POST .../upload[/{path}]` | `uploaded` / `failed` 数组 | 每文件大小、单请求文件数和 spool 字节数均有上限；重名不覆盖，按既有去重规则命名 |

上传解析在 request 私有 spool 中逐 part 流式读取：生产上限为最多 10,000 个文件、累计 2 GiB；超过上限只读取有限前缀后立即终止并清理 spool。单文件上限仍按运行时区分（本地 1000 MiB、daemon 32 MiB）。提供非空 `paths` 元数据时，它是逻辑的 `/` 分隔相对路径；拒绝绝对路径、`..` 和 NUL。没有有效 `paths` 元数据时仅使用 multipart 文件名的 basename；Unix 下反斜杠是合法文件名字符。

## 路径与权限边界

1. 鉴权中间件先确认 bearer/query token、会话归属和用户权限。
2. 本地请求通过 `ResolveForUser` 选择 session workspace 或获准的用户 `/root` 命名空间，并固定一个 `PinnedRoot` 描述符快照。缺失的 pinned root 不得在写请求中按可变 pathname 重新创建。
3. 所有后续目录遍历和最终变更都相对 pinned root：Unix 使用 `openat`、`mkdirat`、`renameat`、`unlinkat`、`fstatat(AT_SYMLINK_NOFOLLOW)`；Windows 使用受信任根句柄、句柄相对打开和 reparse point 校验。
4. 最终组件的符号链接、非目录祖先、越界 `..`、受保护的用户目录和工作区根操作均拒绝。存在性检查只用于候选名提示，真正写入仍使用独占创建或 no-replace rename，避免检查与提交之间的竞态。
5. 复制元数据时，Unix `os.FileMode` 的普通权限来自 `Perm()`；`ModeSetuid`、`ModeSetgid`、`ModeSticky` 显式映射为 Unix `S_ISUID`、`S_ISGID`、`S_ISVTX` 后通过 `fchmod` 设置，保证 `shutil.copy2` 的特殊权限语义不被静默丢弃。

## 原子性与回滚

### 本地 Unix/Windows 写入

- 保存和上传先在目标父目录下创建私有 `mode 0700` staging，再把内容流入临时 inode；完整写入、权限、时间戳和可选标签成功后才发布。
- 覆盖写使用原子 rename；上传/复制使用 no-replace 发布，竞争者占用候选名时保留已完成 staging 并尝试下一个名字，不重复递归复制。
- 删除、重命名和目录复制均以句柄/descriptor-relative 操作为准，不通过重新打开的路径确认对象。
- 任何中途错误都只清理自己拥有的 staging 内容；Unix staging 根在 descriptor 仍打开时检查为空，并用 `fstat/fstatat` 比较设备号/inode 后通过 `unlinkat(AT_REMOVEDIR)` 回收。发现名称已被替换时保留 replacement，不按名误删。Windows 回滚同样只处理当前句柄确认的对象。

### 分享

分享源和 `.share` 目标都先固定根并验证类型，完整内容复制到私有 staging 后才发布。不存在目标使用 no-replace；已有目标按文件 rename 或目录 exchange 语义替换。复制失败不会先移走旧目标，因此旧内容保持可用。

### Daemon

daemon 会话必须有完整 `DaemonMutationDelegate`。delegate 缺失或能力不完整时返回明确错误并 fail closed，绝不回退到 server 本地磁盘。daemon 自己负责本机平台的路径安全、原子性和回滚；server 只在上传解析阶段持有有界 spool，并逐文件把 reader 交给 delegate。

## 资源限制与失败语义

- 上传解析限制文件数量和累计 spool 大小，避免大量“每个文件都未超限”的请求耗尽临时盘；路径字段和未知字段也采用有界读取。
- 请求失败、路径数组长度不匹配、没有文件或单文件超限时，返回既有 HTTP 状态/`uploaded`、`failed` 结构，并保证 request spool 释放。
- 索引同步是成功写入后的 best-effort 回调，不把索引刷新失败转成文件写入失败。
- xattr 标签是可选元数据；不支持 xattr 的文件系统不阻断主操作，其他真实错误仍返回给调用方。

## 测试策略

1. Resolver 单元测试覆盖普通文件、目录、重名、失败回滚、符号链接/越界路径、pinned root 缺失、Unix staging 回收与 replacement 保护。
2. Server handler 测试覆盖六个协议结果、鉴权/daemon fail-closed、`PUT {}` 默认值、multipart 文件数/字节/spool 清理及上传路径规范化。
3. Unix 元数据测试覆盖 `FileMode` 普通位及 setuid/setgid/sticky 到 Unix mode 的映射；Windows 测试编译和句柄相对实现分别在 amd64/arm64 验证。
4. 提交前执行 Go 全量测试、race、vet、build、目标平台交叉编译和 `git diff --check`。路由切流后，再由父 issue 的 box 端到端验收用 Python 读接口核对六个写操作。

## 非目标与后续切流

- 本设计不注册生产路由、不迁移数据库、不改变 Socket 协议、不实现 daemon transport，也不处理 `import` / `preview-import`。
- #2226 负责路由切流；切流前可独立调用 handler 做单元/集成验证，切流后必须复核流式/历史读路径和 box 端到端行为。
