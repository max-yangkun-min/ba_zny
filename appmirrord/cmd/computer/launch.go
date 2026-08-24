package main

import (
	"flag"
	"fmt"
)

// splitDashArgs 把 -- 之后的原样参数摘出来，避免目标程序自己的参数（可能以
// - 开头）被 flag 包当成本 CLI 的选项误解析。
func splitDashArgs(args []string) (before, after []string) {
	for i, a := range args {
		if a == "--" {
			return args[:i], args[i+1:]
		}
	}
	return args, nil
}

func cmdLaunch(args []string) int {
	before, targetArgs := splitDashArgs(args)

	fs := flag.NewFlagSet("launch", flag.ContinueOnError)
	execPath := fs.String("exec", "", "目标可执行文件的绝对路径（必须落在允许挂载的应用目录内）")
	width := fs.Int("width", 0, "虚拟屏幕宽度（默认 1920，仅首次启动生效）")
	height := fs.Int("height", 0, "虚拟屏幕高度（默认 1080，仅首次启动生效）")
	if err := fs.Parse(before); err != nil {
		return 2
	}
	if *execPath == "" {
		die("launch 需要 --exec <path>")
		return 1
	}

	cwd := currentCwd()
	// 走带重试的版本（跟 ensureAlive 共用同一份判断，见 client.go 的
	// callLaunchWithRetry）：全新沙盒的第一条命令如果恰好在宿主侧完成
	// session token 注册之前就发出，appmirrord 会返回 Retryable 的
	// session_token_required——不重试的话，这条命令直接失败，且不像交互
	// 动词那样能在下一次调用时通过 ensureAlive 静默唤醒自愈，因为这本来
	// 就是第一次 launch，没有已缓存的目标可唤醒（Codex review 指出）。
	resp, err := callLaunchWithRetry(
		launchRequest{SessionID: sessionID, Exec: *execPath, Args: targetArgs, Width: *width, Height: *height, Cwd: cwd},
		launchInFlightMaxWait, launchInFlightPollDelay,
	)
	if err != nil {
		die(err.Error())
		return 1
	}
	if err := saveCache(cachedTarget{
		Exec: *execPath, Args: targetArgs, Cwd: cwd,
		Display: resp.Display, Width: resp.Width, Height: resp.Height,
	}); err != nil {
		die(fmt.Sprintf("launch 成功但写本地缓存失败: %v", err))
		return 1
	}
	fmt.Printf("已启动 %s（display=%s, %dx%d）。用 screenshot 确认画面。\n", *execPath, resp.Display, resp.Width, resp.Height)
	return 0
}
