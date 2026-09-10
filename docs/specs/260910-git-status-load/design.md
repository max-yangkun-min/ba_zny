# git/status：不再拖住事件循环，也不再重复查库

对应 #2567 的第一批改动。本切片只解决两件事：**这个接口不该占着事件循环，也不该为同一行
数据反复查 sqlite。**

不改变更条目本身的含义（一条仍然是一个文件），不动轮询频率，不动 daemon 的 RPC 往返次数。

## 1. 问题

`GET /api/agent-board/projects/{id}/git/status` 平均 1.70s、最大 3.66s，8 分钟被调 475 次。
在一个未跟踪文件 24 万个的工作区上逐段测量：

| 环节 | 耗时 | 占用事件循环 |
|---|---|---|
| `git status -z --untracked-files=all` | 0.70s | 否（子进程） |
| 解析成 24 万个 dict | 0.07s | **是** |
| FastAPI `jsonable_encoder` | **1.15s** | **是** |
| `json.dumps` | 0.15s | **是** |
| 另外 4 条 git | 0.05s | 否 |

**关键不是 git 慢，是序列化慢且同步。** 1.37s 的同步 CPU 跑在事件循环线程上，三个项目各轮询
1/s 就是 411% 的循环占用——循环长期饱和，所以慢的不只是 git/status，别的接口跟着一起 hang。
响应 body 54MB。

同时，sandbox runtime 的一次请求里 `get_for_member`（projects ⋈ members 的 JOIN）被执行 **3 次**，
全是同一行，各自开一个 session：

1. `_daemon_project` → `_get_project_or_404`
2. `_daemon_project` → `project_runtime`
3. 本地分支 → `_resolve_project_root`

这些是同步阻塞调用写在 async 路由里，sqlite 一有争用就直接卡住循环。

## 2. 改法

### 2.1 变更列表在服务端封顶

`_parse_porcelain_status` 增加 `limit`，返回 `(列表, 总条数)`；超出上限的记录只计数不构造。
响应补 `total_count` 与 `truncated`，前端显示「已显示 / 总数」并给一句说明。

上限取 500。选它不是因为 500 有什么特殊，而是变更面板本来就是个不做虚拟化的普通列表
（`WorkingTreeDetail.tsx` 直接 `changes.map`），几百行已经是人能看的上限，再多只是把浏览器
一起拖垮。

**截断只会丢未跟踪文件**：git 先输出已跟踪的变更、再输出未跟踪的，所以按顺序截断之后，
`_needs_change_stats`（决定要不要再跑一次 `diff --numstat`）在截断后的列表上判断仍然准确。
这条是正确性依赖，测试里钉住了。

「添加全部变更」和「提交」走的是 `git add -A -- .`，不消费这份列表，所以截断不影响它们覆盖
全量——面板上的提示明确写了这一点，不能让用户以为只提交了看得见的那些。

### 2.2 一次请求只查一次项目行

`project_runtime` 与 `_resolve_project_root` 各加一个可选入参，接收调用方已经查到的那一行；
`_daemon_project` 查一次之后传下去。3 次 JOIN → 1 次。

`_resolve_project_root` 用位置参数而不是关键字参数：测试里普遍用 `lambda *_args` 桩住它，
关键字参数会把这些桩全部打掉。

这两个 helper 被 30 来处路由共用，所以收益不止 git/status——这也是本仓库「回到领域概念统一
贯通、不逐入口打补丁」的做法。

### 2.3 `--no-optional-locks`

`git status` 默认会顺手重写 `.git/index`。这个接口被持续轮询，而智能体自己也在同一个仓库上
跑 git，双方反复抢 index 锁、反复写盘，也在和 sqlite 抢同一块盘。仓库里此前一处都没有加。

对墙钟时间几乎没有影响（实测 0.68 vs 0.75），加它是为了尾延迟和写盘竞争，不是为了平均值。

### 2.4 空状态收敛成一个函数

「项目还没被 Git 管理」的返回在两个 runtime 分支里各写了一份，加字段时必然漏一边。收敛成
`_not_a_repo_status()`。

## 3. 效果

同一份 24 万条的输入：

| | 事件循环占用 | body | 项目行查询 |
|---|---|---|---|
| 改前 | 1.37s | 54.35MB | 3 次 |
| 改后 | 0.04s | 0.11MB | 1 次 |

git 走树的 0.70s 没有变——那部分要换 `--untracked-files=normal` 才能去掉，见下。

## 4. 本切片不做

- **`--untracked-files=all` 改成 `normal`**（0.70s → 0.02s，是最大的一个杠杆）。它会把未跟踪目录
  聚合成一行，改变面板里「一条变更 = 一个文件」的含义，属于产品可见行为变化，要先定。
- **daemon 路径合并 git 调用**。`daemon_execute_command` 每条 git 是 prepare + execute 两次 WS RPC，
  5~6 条 git = 10~12 次往返。sandbox 路径上前 4 条 git 只占 0.05s，串行不是主要矛盾；daemon 路径
  才值得做成一次复合命令。
- **轮询频率本身**。两个 consumer 共用 `["agent-board","git-status",projectId]` 但 staleTime 不一致
  （30s vs 默认 0），等于这份缓存永远 stale。1/s 的真正触发源还没坐实，不在本切片里猜着改。
