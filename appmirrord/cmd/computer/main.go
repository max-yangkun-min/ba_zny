// computer — 沙盒内通用 GUI 软件像素级操作 CLI，appmirrord 的瘦客户端。
//
// 跟 chrome-cli 同构：生命周期（懒启动/幂等 spawn）交给 appmirrord 处理，交互
// 动作（点击/输入/截图）直接对着 appmirrord 管理的虚拟屏幕（X11 display）发送，
// 不逐条经过 appmirrord 转发。appmirrord 不对 CLI 之外的调用方开放，这是唯一
// 入口——不管是 agent 手敲、通用 Skill，还是 Solution 定制工具函数（如 AFSIM
// 的 launch_display()），一律只能通过这个命令间接触达 appmirrord。
//
// 详细背景见 docs/specs/260721-generic-gui-app-mirror/{requirements,design}.md。
package main

import (
	"fmt"
	"os"
)

const help = `computer — 沙盒内通用 GUI 软件像素级操作 CLI（appmirrord 的手）

  computer launch --exec <path> [--width <n>] [--height <n>] [-- ARG...]
                                    显式启动目标应用（幂等，同 exec/args 重复调用不重复拉起）
  computer status                  查看当前会话的目标/分辨率，调试用
  computer screenshot [-o path]    截取当前虚拟屏幕画面，落盘 PNG
  computer click --x <x> --y <y> [--button left|right|middle] [--double]
                                    向指定像素坐标发送鼠标点击（越界坐标本地拒绝，不发送）
  computer type --text <text>      输入文本到当前焦点控件
  computer key <key>               发送按键或组合键（如 ctrl+s）
  computer scroll --dx <n> --dy <n>  在当前光标位置滚动
  computer drag --from-x --from-y --to-x --to-y  按住拖动
  computer wait <秒数>             本地等待，上限 30 秒

  首次调用交互动词时，如果本会话已经 launch 过目标但 appmirrord 侧不在运行
  （比如被空闲回收），会用缓存的 exec/args 自动唤醒；如果本会话从未 launch
  过任何目标，会直接报错并引导先调用 computer launch。

  会话隔离: 缓存文件按 BLADE_SESSION_ID 区分，无该环境变量时退化为固定路径，
            方便技术团队手动调试。
  环境变量: BLADE_APPMIRRORD=http://127.0.0.1:9224
  每个动作成功后建议用 screenshot 确认结果——人工可能同时通过 VNC 操作同一块
  虚拟屏幕，连续动作之间画面不保证严格符合预期。
`

func die(msg string) {
	fmt.Fprintf(os.Stderr, "computer: %s\n", msg)
}

func main() {
	if len(os.Args) < 2 {
		fmt.Print(help)
		os.Exit(1)
	}
	verb := os.Args[1]
	if verb == "--help" || verb == "-h" {
		fmt.Print(help)
		return
	}
	rest := os.Args[2:]
	var code int
	switch verb {
	case "launch":
		code = cmdLaunch(rest)
	case "status":
		code = cmdStatus(rest)
	case "screenshot":
		code = cmdScreenshot(rest)
	case "click":
		code = cmdClick(rest)
	case "type":
		code = cmdType(rest)
	case "key":
		code = cmdKey(rest)
	case "scroll":
		code = cmdScroll(rest)
	case "drag":
		code = cmdDrag(rest)
	case "wait":
		code = cmdWait(rest)
	default:
		die(fmt.Sprintf("未知子命令: %s（--help 查看用法）", verb))
		code = 1
	}
	os.Exit(code)
}
