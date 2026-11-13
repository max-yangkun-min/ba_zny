---
blade_builtin: true
name: remote-computers
description: >
  在用户自己的其他电脑上干活的操作手册：通过 `blade remote-computer` 命令
  在用户接入的机器上执行命令、读写文件和查看窗口。当用户说"在我公司那台电脑上…"、
  "去我的 Mac 上跑一下"、"把结果放到我另一台机器上"、"我台式机上有个文件"，
  "操作我桌面的 WPS"、"帮我点击本机窗口"，或任务需要访问只存在于用户某台机器上的数据、环境、软件时，先读本 skill。
  前提：用户已经把那台电脑接进来了（设置页的“设备与连接”里连接）。
---

# 远程电脑（blade remote-computer）

用户可以把自己的多台机器接进 Blade。你可以在这些机器上执行命令、读写文件，
用来处理只存在于那台机器上的数据、环境或软件。

**这是用户自己的电脑，不是沙盒。** 上面有他的真实文件和真实环境。
只做被交代的事：不要顺手清理、不要为了方便装东西、不要改动配置。
需要装什么、需要删什么，先问。

## 先选电脑，再干活

**用户接入的电脑默认参与每次对话。** 先查看列表，确认目标电脑在线且本次对话可用。

```
blade remote-computer list              # 有哪些电脑，哪台在线，本次对话哪台能用
blade remote-computer start <电脑>      # 经用户同意后，重新启用已停用的电脑
```

「在线」和「本会话可用」是**两件独立的事**：在线指那台电脑此刻连着后端，
可用指这次对话没有停用它。离线不改变可用设置，等它连上就能用。

用户也可以在输入框的「连接」里自己勾选。他取消勾选就等于收回了这次对话对那台机器的操作权，
你会立刻拿到「尚未启动」的错误——这时候不要自己偷偷 `start` 回来，问他。

电脑用名字指代即可。同名的多台会报错并列出 id，那时候改用 id。

## 干活之前先看一眼那台电脑

```
blade remote-computer info <电脑>
```

它会告诉你这台机器的系统、**用户主目录**、daemon 工作目录、允许访问的根目录。
不同机器的路径布局完全不一样，别照搬上一台的假设。

**相对路径按那台电脑的用户主目录解析**，不是按你自己的工作目录。要去别处传绝对路径。

## 命令与文件

`exec` 执行命令，`ls` / `stat` / `cat` / `write` / `mkdir` / `rm` / `mv` / `cp` 处理文件，
`push` / `pull` 搬大文件。具体用法看 `blade remote-computer <子命令> --help`。

有几件事光看帮助看不出来：

- **`exec` 能碰到进程权限范围内的任何路径，文件子命令不能。** 后者被限制在那台电脑的
  可访问根目录内（主目录，以及用户额外配置的）。要动这些根目录之外的文件，用 `exec`。
- **`cat` / `write` 是给小文件的**：读 12 MB、写 32 MB 封顶。它们走的是控制通道，
  大内容会把那台电脑的心跳一起堵住。
- **搬文件用 `push` / `pull`**，上限 2 GB，断了会从断点继续。它们走独立通道，不影响别的操作。
- `cat` 只处理文本，遇到二进制会拒绝——要看二进制内容就 `pull` 回来。

## 查看电脑画面

用 `blade capture --computer <电脑> list` 找窗口，再用 `screenshot --id <窗口> --output <沙盒路径.png>` 获取截图，最后用 Read 看图。截图保存在你的沙盒，不在用户电脑上。

需要让用户持续预览时用 `start`，结束用 `stop`；实时预览不会自动成为你能看到的图片，需要判断当前画面时仍用 screenshot。完整参数看 `blade capture --help`。电脑需要系统屏幕录制权限。

## 用 agent-desktop 操作 Windows 桌面应用

Windows 桌面客户端随 daemon 分发 `agent-desktop`，并把它加入本机 daemon 的 PATH。安装状态不代表权限和窗口已就绪，先确认它可用：

```
blade remote-computer exec <电脑> -- agent-desktop status
blade remote-computer exec <电脑> -- agent-desktop version
```

它通过 Windows UI Automation 读取控件树，不是浏览器工具。代表性低速流程按“观察 → 一次动作 → 再观察 → 核对结果”执行：

```
blade remote-computer exec <电脑> -- agent-desktop skills get desktop
blade remote-computer exec <电脑> -- agent-desktop skills get platform
blade remote-computer exec <电脑> -- agent-desktop list-windows
blade remote-computer exec <电脑> -- agent-desktop snapshot --window-id <窗口ID> -i
blade remote-computer exec <电脑> -- "agent-desktop click '<snapshot-ref>'"
blade remote-computer exec <电脑> -- agent-desktop snapshot --window-id <窗口ID> -i
```

`exec` 传递的是远端 shell 命令。从沙盒 Bash 调 Windows 时，把含引用、文本或带空格路径的整条命令包在双引号中，保留里面的 PowerShell 单引号；只在 Bash 中单独引用一个 ref，会在传参后丢掉引号，导致 PowerShell 把 `@` 当作表达式。

每次切换窗口、标签页、菜单或弹窗后都要重新 `snapshot` / `find`，引用只属于产生它的 snapshot。`AMBIGUOUS_TARGET` 要按错误详情选择 `--window-id`；`STALE_REF` 表示界面可能已经变化或动作已经送达，先重新观察和核对，不能盲目重试。窗口前台焦点失败时只能先用 `focus-window`，再重新观察；若 `focus-window` 返回 `ACTION_FAILED` 或仍无法确认焦点，必须停止本轮桌面动作并报告，禁止使用 WScript、Win32/PInvoke、PowerShell `AppActivate`、窗口句柄脚本或其他脚本模拟聚焦。控件写入优先使用 `set-value`，`type --headed` 需要确认焦点后再用。

WPS 的编辑页和文件对话框可能属于不同进程（例如主窗口为 `wpsoffice.exe`，另存为由 `wps.exe` 承载）。发出快捷键后先从窗口列表确认真正的弹窗，再对它观察和操作，不能只因原进程中找不到弹窗就重复输入。

按 #4227 交接案例操作 WPS 文字和演示时，完成标题、表格、图片或图表后，必须保存、关闭、重开并核对文件内容与排版。文件拖动要同时核对源文件消失、目标文件存在和内容一致；验证过早时等待后重查，不重新执行已经送达的拖动。WPS 的结果只能说明 WPS，不替代 Microsoft Word / PowerPoint 的结论。

本机 agent-desktop 1.2.0 的已知限制要保留在结果中：窗口焦点和多进程启动可能需要重试；离线游戏可以记录离散按键是否送达，但不能把“能输入”说成“能实时完成目标”；`key-down` / `key-up` 在本轮调用方式下可能返回 `ACTION_NOT_SUPPORTED`，遇到该结果应停止继续尝试并报告限制。不要为了绕过限制改用脚本、Office API 或人工代操作来宣称 agent-desktop 已完成。

## 搬一整个目录

`push` / `pull` **只传单个文件**。要搬目录，自己打包：

- 取回来：先 `exec` 在那台电脑上打成一个包，再 `pull`，然后本地解开
- 送过去：先在本地打包，`push` 过去，再 `exec` 解开

别用循环逐个文件传——每个文件都是一次完整往返，几十个文件就会慢得离谱。

## 别把它当成默认手段

能在自己工作区做完的事就在自己工作区做。远程电脑是为了**够到那台机器上才有的东西**——
本地没有的数据、装不了的软件、连不上的内网。每一次远程调用都比本地慢，也都动着用户的真实机器。
