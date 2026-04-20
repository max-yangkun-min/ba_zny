# 为什么需要 supervisor.sh

> 这份文档解释 PR2 为什么要引入容器内 supervisor 脚本，而不是让 LLM 自己在命令里加 `> log &` 之类的重定向。内容偏 Linux 进程与终端知识，对不熟悉这块的读者可能反直觉。design.md 描述"怎么做"，本文档描述"为什么必须这么做"。

## 直觉方案为什么不够

最直觉的想法：既然 BgBash 就是"跑一个后台命令"，能不能让 LLM 自己写
```bash
npm run dev > /workspace/.agent/bg_logs/dev.log 2>&1 &
```
host 拿到 `$!`（pid）就完事了？

这个方案只解决了一件事：**日志落盘**。但后台进程管理里远不止日志这一个问题。下面逐一看被遗漏的 5 个问题，每一个单独拿出来都足以让 BgBash 坏掉。

## 问题 1 — 整组 kill（最核心，LLM 做不到）

### 现象
`npm run dev` 启动后，node 会 fork 出 webpack / esbuild / nodemon 等子进程。用户按 ESC 或 agent 调用 `stop` 时，期望"这条 bg 任务的所有进程都停"。

### 为什么简单 kill 不行
- `cmd &` 后 host 只拿到 `$!`，即 npm 的主进程 pid。
- `kill $pid` 向 npm 发 SIGTERM，但它的子进程（webpack dev server）默认不会一起收到信号。
- 结果：npm 退出了，webpack 还占着 5173 端口继续跑，下次再 `vite` 直接报 "port in use"。

这不是理论问题。issue #496 的根因 B-1 就是这个场景，写死在验收标准里：
> 集成测试：沙盒内启动 `sleep 300 & sleep 400`，停止时两个 sleep 都被杀
> 集成测试：启动 `python -m http.server 8000` 然后停止，8000 端口释放

### 正确做法
Unix 有"进程组"（process group）概念，`kill -TERM -- -$pgid`（注意 pgid 前面的负号）向**整组**发信号。要用这套机制必须：
1. **启动时**显式创建新进程组：`setsid <cmd>` 或 shell 的 `set -m` + job control。仅 `cmd &` 默认沿用父进程的 pgid，整组 kill 就会把父 shell 也杀了。
2. **记录 pgid** 到一个已知位置，stop 时读出来。

### 为什么 LLM 不能自己做
prompt 里写"请用 setsid 启动并把 pgid 写到 /tmp/pgid" 这种约定会在以下情况失败：
- LLM 忘写（提示词膨胀到一定程度，约束会被忽略）
- LLM 写错（setsid 的参数、重定向顺序易错）
- LLM 写的命令本身不 fork 子进程时显得"多余"，下次它可能就简化掉了
- 每条 bg 命令都要写一遍同样的样板，token 浪费

这件事本质是**系统级不变式**，不是命令级习惯，必须由工具层保证。

## 问题 2 — exit_code 采集

### 现象
agent 跑完一个后台编译任务，想知道"成功了还是失败了"。

### 为什么简单 & 不行
- `cmd &` 后 shell 把 cmd 变为后台进程；进程退出后成"僵尸进程"，等着父进程调 `wait` 回收。
- 如果父 shell 已经退出（docker exec 返回），僵尸被 init 接管并立即 reap，**exit code 彻底丢失**。
- 如果让 LLM 在命令里写 `cmd; echo $? > /tmp/status`，在 `cmd` 被 SIGKILL / OOM killer 杀掉时，`echo` 那条语句根本不会执行 —— 因为 shell 进程本身也死了。

### 正确做法
必须有一个**常驻 wait 者**：父进程调用 `wait $pid` 阻塞等待，拿到 exit code 再写文件。这个 wait 者还必须用 trap 处理自身被杀的场景（best-effort）。

supervisor 脚本就是这个 wait 者。没有它，exit code 要么丢要么不可靠。

## 问题 3 — 启动成功握手

### 现象
agent 调 `run_background("vite")`，工具立即返回 "task_id=bg-1"。过了一秒 agent 查状态，日志是空的。agent 要怎么知道 —— 是还没启动完，还是镜像里压根没装 vite、命令当场就挂了？

### 为什么简单 & 不行
`docker exec -d cmd`（detach 模式）会立即返回，host 完全不知道容器里的进程起没起来。
- 写错命令 → 瞬间失败，detach 模式下 host 收不到任何信号
- cwd 不对 / 缺依赖 → 同上
- 镜像缺 setsid、缺 bash → 同上

用"等 3 秒再看日志是不是空的"作为启发判断，不可靠也不优雅。

### 正确做法
supervisor 作为容器内常驻进程，启动后原子写一份 `status.json` + `pgid` 文件。host 在启动后 3 秒内轮询这两个文件：出现且 `run_nonce` 匹配 → 启动成功；3 秒超时 → 启动失败，抛明确错误。

这是 host 与容器之间唯一可靠的"握手"通道。

## 问题 4 — detach 与 exit_code 的死结

### 现象
docker exec 提供两种模式：
- `detach=False`：host 阻塞直到命令退出。**能拿 exit code**，但 bg 任务整个生命周期会占住调用线程，根本不算"后台"。
- `detach=True`：exec 立即返回。**拿不到 exit code**（Docker API 就没这通道）。

只用其中一种都破功。

### 正确做法
让 detached exec 里跑一个**容器内常驻进程**（= supervisor），它在容器里做 `wait` 拿 exit code，host 通过文件读取。这是绕开 Docker API 限制的唯一干净做法。

换句话说：不是因为我们"想用" supervisor，是 Docker API 的设计让我们**必须**有个容器内常驻者来桥接"后台执行"和"结果可读"。

## 问题 5 — 命令转义与注入面

如果让 LLM 给出完整 shell 串：
```bash
npm run dev > /workspace/.agent/bg_logs/dev.log 2>&1 &
echo $! > /workspace/.agent/bg_logs/dev.pid
```
host 需要把"命令""日志路径""pid 文件路径"都作为字符串拼接后通过 `sh -c` 执行。这有几个坏处：
- 路径含空格 / 引号 → 拼接出错
- 恶意命令或错误命令 → `$(...)` 内嵌子 shell 注入
- 每次都要 `shell_quote`，出错面大

**supervisor 的 argv 契约**把用户命令、cwd、bg_id、run_nonce 拆成独立位置参数：
```
_supervisor.sh start <bg_id> <run_nonce> <cwd> <cmd>
```
host 端用 `docker exec cmd=[...list...]` 直接传 argv，**完全不经过 shell**。supervisor 内部 `cd -- "$3"` + `sh -lc "$4"`，每个参数独立引号保护。注入面被完全消除。

## 综合对比

| 问题 | "LLM 自己重定向" | supervisor.sh |
|---|---|---|
| 日志落盘 | ✅ | ✅ |
| 整组 kill 子进程 | ❌ 根本做不到 | ✅ setsid + pgid |
| exit_code 采集 | ❌ SIGKILL/OOM 下丢 | ✅ 常驻 wait + trap |
| 启动成功握手 | ❌ 只能启发判断 | ✅ status.json + run_nonce |
| detach + exit code | ❌ API 层面不可能 | ✅ 容器内常驻桥接 |
| 命令注入面 | ❌ shell 拼接 | ✅ argv 契约 |

"LLM 自己重定向"看起来简单，是因为它**只看到 6 个问题里的 1 个**。一旦把另外 5 个补齐，复杂度会迅速回到 supervisor 的水平，而且是以"对 LLM 提示词约束"的形式出现，更脆弱。

## 能简化到什么程度

如果愿意牺牲某些能力，supervisor 可以更薄：

- **放弃 exit_code**（不关心成功/失败）→ 可以去掉 `wait` + trap，supervisor 变成纯"setsid + 写 pgid"。约 20 行 bash。
- **放弃启动握手**（相信命令永远启动成功）→ 可以去掉 `status.json`，host 等 `pgid` 文件出现即可。
- **放弃整组 kill**（相信用户命令不 fork）→ 可以不用 setsid。**但这是 B-1 的根因，不能放弃**。

当前 design 选的是"都保留"。最不能放弃的是 #1 整组 kill，这是 issue #496 的硬验收标准。其他能力成本不高、收益明显，一并做掉。

## 参考

- issue #496 方案要点
- `man 2 setsid` — 新 session / 新 pgroup 语义
- `man 2 kill` — "If pid is less than -1, then sig is sent to every process in the process group whose ID is -pid"
- `man 3 wait` — wait 与僵尸进程
- Docker Engine API — `POST /containers/{id}/exec` 的 Detach 字段无 exit_code 回通道
