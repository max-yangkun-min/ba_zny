# 多运行时会话执行模型(设计草案)

> 状态:草案 / 待评审 · 2026-08-10
>
> 一句话:**每个会话绑定一个 home 运行时作为本地文件系统与状态真相源;其它环境按能力 attach 进来,只做取文件与跨机执行。会话文件只在 home 维护——跨环境操作显式成 `pull` / `push` / `run-on`,边界可见且稀少。**

## 背景与问题

智能体运行代码需要沙盒。现状是一个云上 Linux 沙盒;另外通过 daemon 把运行环境延伸到用户的电脑、手机上。由此产生异构执行环境:

- A 环境(沙盒)有完备的 Python 与库,适合计算;
- B 环境(用户设备)有特定软件、外设接口(相机、扫描仪、打印机)。

需要回答:执行命令时能不能指定运行时?怎么把多个环境缝到一起(典型场景:识别程序装在沙盒里,图像从手机 daemon 拿到,跑沙盒里的程序出结果)?以及——**多文件系统会不会让大模型理解不了当前局面?**

## 世界上的做法(收敛结论)

抽象出来是异构执行环境的调度问题,业界收敛到两个核心思想:

1. **按能力寻址,不按机器寻址。** CI runner(`runs-on: [gpu,linux]`)、K8s nodeSelector/device-plugin、Ray `@remote(resources={...})`、Selenium Grid capabilities、Nomad/Slurm constraints——没有一个成熟系统让上层写死「在 B 机器上跑」。环境广告自己有什么能力,上层声明需要什么,中间一层匹配。按机器名点名是最脆的一档(会掉线、会漂移、非技术用户说不清)。
2. **显式的数据平面。** 跨环境难的从来不是发命令,是搬字节。CI artifact、Ray object store 都用「按 handle 引用 + 中心中转」,而不是假装有一个透明共享的文件系统。

## 核心模型:一个 home,若干 attached

### home 运行时

- **默认 = 会话自己的 sandbox**,唯一能保证整个会话生命周期在线的环境。
- 智能体的默认 FS:`ls`/`cat`/读写就是它。
- 会话持久化工作区,`replay` / `rewind` / 历史投影只对它推理。
- **会话期内固定**,不迁移。

### attached 运行时(secondary)

- 手机、我的电脑等,按能力标签广告:`camera` / `scanner` / `gpu` …
- 只是能力提供者,产出 **artifact handle**,不落 home。
- 会话**不在它身上维护任何文件**;它自有的文件属于设备,不是会话状态。
- 可随时 attach / detach,离线只是「能力暂不可用」。

> **必须分清:会话自有的持久状态(只在 home) vs 设备自有的状态(属于设备,通过能力访问、用 handle 引用)。** 「不在其它机器维护 session 文件」不等于「其它机器没有文件」。

## 为什么会话状态必须钉死在单一 home

不是省事,是硬约束。会话要持久化,还要支持 rewind / replay / 历史投影。若状态摊到手机、笔记本:

- 手机一半时间离线,回放历史时那半状态就没了 → 历史重建不出来;
- 「流式与历史必须产生相同结果」直接破功(本仓库返工最多的一类缺陷);
- compaction、检查点恢复全要跨机推理,复杂度爆炸。

把会话状态钉死在单一 home,上述机制永远只对一个 FS 推理。

## 数据怎么流

server 是中心 broker:secondary 产出 handle,想留住就 `pull` 回 home;跨机执行时 home 把 handle 作为 `inputs` 交给目标环境。

```
        pull(h)                       run(inputs=[h])
  ┌──────────────┐              ┌──────────────────┐        ┌──────────────┐
  │  手机         │─ artifact ─▶ │  home · sandbox   │─────▶ │  识别程序     │
  │ camera photos │              │  会话 FS · 真相源  │        │  装在 home    │
  └──────────────┘              │  /work   history  │        └──────────────┘
  ┌──────────────┐              │                   │
  │  我的电脑      │─ artifact ─▶ │                   │
  │ scanner office│   pull(h)    └──────────────────┘
  └──────────────┘
```

图像识别场景:

```
h     = phone.capture()          # → artifact://<sess>/ab12  (远程对象)
local = pull(h)                  # → /work/photo.png         (现在是本地文件)
run("recognize /work/photo.png") # 本地路径,照常,无跨环境歧义
```

## 工具签名

```text
# home 会话期固定,只读
session.home                       → "sandbox-xxx"

# 环境注册表 —— 平台提供的上下文,只读
environments.list()
  → [{ id, name:"手机", role:"secondary",
       online:true, labels:["camera","photos"] }, …]

# 能力调用:产出 handle,不落 home
phone.capture()               → handle   # "artifact://<sess>/ab12"
scanner.scan()                → handle

# 把远程对象取进 home,之后就是普通本地文件
pull(handle)                  → "/work/photo.png"
# 把 home 本地文件推成 handle,供跨机执行使用
push("/work/model.pt")        → handle

# 跨环境执行:target 按能力选或点名;跨机输入只收 handle
run(cmd, target={label|needs|id}, inputs=[handle…])
  → { stdout, artifacts:[handle…] }

# 无 target = 就地在 home 跑,和单环境完全一样
run(cmd)                      → { stdout }
```

**关键契约:** 跨环境 `run` 的 `inputs` 只接受 handle,不接受裸本地路径——「把 A 的路径直接喂给 B」在类型上就写不出来,那个经典幻觉从源头消失。

## 人类/开发者视角:像 adb 一样看见运行时

前面主要写了智能体视角。开发者需要一眼看见"当前有哪些运行时、我站在哪、谁在线"。这里刻意押在 **adb 心智模型**上——不是因为像,而是因为最省认知:`adb` 的模型和本设计几乎一一对应,而开发者与大模型对它都烂熟(训练数据海量)。

| adb | 本模型 |
|---|---|
| `adb devices` 列设备 + 状态 | `blade runtimes` 列运行时 + presence |
| 默认设备 / `-s <serial>` 指定 | home(默认) / `target=id` 点名 |
| `adb push` / `adb pull` | `push` / `pull` |
| `adb shell` / `adb -s x shell` | `run` / `run(target=x)` |
| device / offline / unauthorized | online / offline / 未授权 |

第二个可借的先例:`docker context ls` / `kubectl config get-contexts` 用 `*` 标出"当前所在 context"——正好表达 **home = 当前所在地**。

### CLI 表面草图

```bash
blade runtimes                         # 一眼看全局(adb devices 的感觉)
# NAME         ROLE     STATUS    CAPABILITIES
# sandbox  *   home     online    python3.11 gpu
# 手机          device   online    camera photos
# 我的电脑       device   offline   scanner office
#          ↑ * = home,当前会话的本地

blade runtimes --json                  # 机器可读,给 agent / 脚本

blade pull  <handle> [dest]            # 远程对象 → home
blade push  <path>                     # home 文件 → handle
blade run  -t <name|label> -- <cmd>    # 在某个 runtime 上跑
blade run  -- <cmd>                    # 无 -t = 默认 home,等于本地
```

targeting 用**统一的 `-t/--target`** 贯穿所有命令(对应 adb 的 `-s`),不要每个命令各发明一套。CLI 在沙盒里,照旧走 REST 打到 server。

### 该不该进 blade CLI

符合判据。判据是「平台自己的能力可以进,把用户/开发者的东西包一层不行」——**运行时注册表是平台自己的能力**,和 `adb devices` 是 adb 自己的东西一样,不是包装开发者的业务 CLI(对照被拒的 #1457 包装 dev server、#1424 包装业务 CLI,这条干净通过)。

### 一条必须守的边界(coverage-scan)

`blade runtimes` 背后的注册表,必须与「智能体的 `environments.list` 工具」「Web 上的运行环境列表」是**同一个领域概念、同一个数据源、同一个 server endpoint**。不要各写一份 listing——那正是本仓库最高频的"改了一个入口漏了另一个"。正确形态:

> **一个 registry(server 维护 presence)→ 三个薄视图:CLI / agent 工具 / Web UI。**

### naming

`blade` CLI 是开发者 + 智能体的面,用 `runtimes` / `devices` / `capabilities` 这类技术词没问题;但**面向终端用户的 Web UI** 按不变量用业务语言("运行环境"、设备名),不要把 `runtime` / `serial` 漏到财务法务市场用户眼前。同一个 registry,两套词表,不同受众。

## 生命周期规则

| 类别 | 规则 |
|---|---|
| FIX | home 在会话创建时确定,默认 sandbox,会话期不变。换 home = 迁移整个工作区,不做。 |
| FIX | 会话持久状态只在 home。replay / rewind / 历史投影永远只对一个 FS 推理。 |
| FREE | secondary 可随时 attach / detach。无状态、来去自由;离线即「该能力暂不可用」,返回可恢复反馈,不静默挂起。 |
| FREE | 产出想留住就 pull 回 home;没 pull 的,下一步当它不存在。secondary 上不为会话攒状态。 |
| EDGE | secondary 上要多步且保留工作目录的任务,打包成一个逻辑单元一次跑完,或只 pull 结果;需要长期有状态就搬回 home。 |

## 大模型能不能理解当前局面

会,多文件系统本身增加认知负担,但**混乱几乎全集中在一个点:这个路径到底在哪台机器的 FS 上**。只要不含糊,模型处理得好;一旦含糊,它会静默假设「A 写的文件 B 也能看到」然后失败还不报错。

**不要做透明多 FS(统一虚拟文件系统)。** 那是真正让它懵的东西:路径看起来本地、行为却远程,延迟/失败/一致性全隐式。正确方向反过来——让跨环境在语法上就显眼。

**塌缩成模型见过一百万遍的模型:** 给它的世界观就三句话(见下)。这样 N 个文件系统被压回成「1 个本地 FS + 把外部对象取进来的动作」,而后者(`curl -o` / `scp` / `adb pull` / `s3 cp`)模型有海量训练数据。90% 的文件操作发生在 home,和单环境一模一样。

三个让「路径歧义」根本无法发生的机制:

1. **handle 长得不像路径**(`artifact://…`,绝不是 `/home/user/x.png`),一眼能分本地/远程。
2. **让工具契约拦住错误**:跨机 `run` 的 `inputs` 只收 handle,模型想犯错在类型上就做不到。
3. **地点少、用业务名**(工作台 / 手机 / 我的电脑),不用 machine-id / UUID。

### 给模型的世界观(提示词草案)

> **你住在工作台。** 这里的文件系统是你的,`ls`/`cat`/读写全部照常,和单环境没区别。
>
> **其它设备(手机、我的电脑)你没法直接浏览。** 你可以让它们产出东西(拍照、扫描、跑某个装在那儿的程序),拿回来的是一个 handle。
>
> **要用某个 handle,先 `pull` 到工作台,** 它就变成一个普通本地文件,之后一切照常。

### 会懵 vs 不懵

```text
✕ 伪装成一个 FS · 静默失败              ✓ 边界可见 · 无路径歧义
save("/data/photo.png")               h     = phone.capture()   # artifact://…
run("recognize /data/photo.png",      local = pull(h)           # /work/photo.png
    on="sandbox")  # 没这文件→静默失败   run("recognize /work/photo.png")
```

**判断标准:** 每让一次跨环境操作伪装成普通文件操作,认知负担与静默失败涨一分;每让一次显式成 `pull` / `push` / `run-on`,负担趋近于零。目标不是消灭边界,是让边界可见且稀少。

## 与本仓库不变量的关系

- **Context, not control.** 环境注册表 + 能力标签是平台提供的**上下文**,由智能体(有上下文)决定用哪个环境;平台只提供匹配、传输、隔离机制,不做后端自动路由编排。
- **平台提供通道,不改写用户的东西。** secondary 的设备自有文件属于设备,平台只中转 handle,不接管。
- **安全边界。** 用户真实设备上的 daemon **不给智能体裸 shell**,外设做成具名能力 + 沙盒边界;跨用户隔离、鉴权、任意代码执行边界继续适用。
- **流式与历史一致。** 单一 home 是这条不变量在多环境下能守住的前提。

## 待拍板的决策

1. **home 默认 = sandbox** 还是允许用户以本地电脑为主?(建议:默认 sandbox,因为只有它保证全程在线。)
2. **secondary 的执行面**:纯具名能力,还是也开放「带白名单的 `run(target=laptop)`」通用计算?(安全不变量要求不给裸 shell。)
3. **handle 生命周期**:TTL、谁清理、大文件分片——草案未定,broker 侧需要,否则堆垃圾。

## 下一步

挑一个往深里走:

- handle 中转协议(server 侧怎么搬字节、TTL、大文件分片);
- `environments` 注册 + presence 的数据模型。
