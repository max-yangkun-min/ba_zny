package main

import "fmt"

func cmdStatus(args []string) int {
	resp, err := callStatus(sessionID)
	if err != nil {
		die(err.Error())
		return 1
	}
	if !resp.Running {
		fmt.Println("没有正在运行的目标（先调用 computer launch --exec <path> [-- ARG...]）")
		return 0
	}
	fmt.Printf("运行中: %s %v（display=%s, %dx%d）\n", resp.Exec, resp.Args, resp.Display, resp.Width, resp.Height)
	return 0
}
