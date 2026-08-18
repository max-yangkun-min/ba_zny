---
blade_builtin: true
name: app-mirror
description: >
  操作沙盒里已经挂载好、但没有专属无头 API 的 GUI 软件——通过 `computer`
  命令做像素级的截图/点击/输入，用户在「电脑镜像」面板实时围观、随时接管。
  当用户要求"打开/操作某个可执行文件"，而这个软件既不是网页（不该用 chrome）、
  又没有专门的命令行/脚本接口时，先读本 skill，再在 bash 里调用 `computer ...`。
  如果目标软件已有专属的无头控制脚本或 API，优先用那条路径，本 skill 只是兜底。
---

# 电脑镜像（computer）——没有专属 API 的 GUI 软件兜底操作手段

`computer` 驱动沙盒里一块虚拟屏幕，把镜像里指定的可执行文件的画面实时投给用户
的「电脑镜像」面板，鼠标/键盘操作也可能被用户接管——跟 `chrome` 之于网页是同一
个思路，只是这里操作的是普通桌面程序，不是浏览器页面。

## 什么时候用

- 用户要求操作的是一个**已经挂载在沙盒里的可执行文件**（不是网页、不是你自己
  能直接调用命令行完成的任务）；
- 这个软件**没有**专属的无头脚本/API——如果有（比如某软件提供了命令行批处理
  接口），优先用那条路径，`computer` 只是"没有更好办法时"的兜底手段；
- 不确定目标文件是否真的在沙盒里：直接 `computer launch --exec <path>` 试，
  路径不存在会直接报错说明，不需要你自己先 `ls`/`find` 探测。

## 命令一览

```
computer launch --exec <path> [--width <n>] [--height <n>] [-- ARG...]
                                  显式启动目标应用（幂等，同 exec/args 重复调用不重复拉起）
                                  不传 --width/--height 时默认 1920x1080，一般不需要指定
computer status                  查看当前会话的目标/分辨率，调试用
computer screenshot [-o path]    截取当前虚拟屏幕画面，落盘 PNG
computer click --x <x> --y <y> [--button left|right|middle] [--double]
                                  向指定像素坐标发送鼠标点击（坐标越界本地拒绝，不发送）
computer type --text <text>      输入文本到当前焦点控件
computer key <key>                发送按键或组合键（如 ctrl+s）
computer scroll --dx <n> --dy <n>  在当前光标位置滚动
computer drag --from-x --from-y --to-x --to-y  按住拖动
computer wait <秒数>             本地等待，上限 30 秒
```

会话内第一次调用任意交互动词（`screenshot`/`click`/...）时，如果目标应用还没
启动，会自动用你之前 `launch` 过的 `exec`/`args` 唤醒（比如被空闲回收后）；如果
本会话从来没有 `launch` 过任何目标，会直接报错并提示先调用 `launch`——不会凭空
猜一个目标去启动。

## 用法

```bash
computer launch --exec /opt/apps/某工具/bin/某工具
computer screenshot -o /tmp/look.png
# 用文件读取工具打开 /tmp/look.png 看清当前画面，判断下一步坐标
computer click --x 500 --y 300
computer screenshot -o /tmp/look.png   # 操作后重新截图确认，同一路径覆盖即可
```

**闭环操作：每个动作之后用 screenshot 确认结果**——跟 `chrome` 的"操作后核对"
是同一个道理，只是这里没有文字/DOM 可读，只能靠截图判断。人工可能同时通过
镜像面板操作同一块虚拟屏幕，连续两个动作之间画面不保证严格符合预期，这是
已知限制，不是架构问题；确认方式就是老老实实截图看。

**坐标怎么来**：`screenshot` 输出里带当前分辨率，直接在这个分辨率的画面截图上
目测/读取目标坐标即可，不需要额外换算。

## 边界

- 只在沙盒里已经挂载好目标软件时才有效——`computer` 不负责把软件装进沙盒，
  那是部署时的事，跟你能不能用这个命令无关。
- 不要为了"看起来更专业"而给一个本来有文字界面的任务硬套 `computer` 的
  截图操作——命令行能完成的事，直接跑命令行，效率更高、也不用截图判断。
