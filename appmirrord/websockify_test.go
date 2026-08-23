package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// setupWebsockifyStub 把 websockifyBin 换成一个只记录调用参数、然后常驻的桩程序。
func setupWebsockifyStub(t *testing.T, root string) (logFile string) {
	t.Helper()
	logFile = filepath.Join(root, "websockify-calls.log")
	stub := filepath.Join(root, "stub-websockify.sh")
	writeExecutable(t, stub, "#!/bin/sh\necho \"$@\" >> \""+logFile+"\"\nsleep 300\n")
	websockifyBin = stub
	return logFile
}

// TestStartWebsockify 旧场景 TestEnsureWebsockifyIdempotent 里"幂等跳过"这条
// 语义现在归 actor（同一个 sessionState 的 streamInfoReq 发现 websockifyCmd
// 仍存活就直接复用，不重新调用 startWebsockify），startWebsockify 本身现在
// 是无状态的纯拉起函数，每次调用都会真的起一个新进程——这条测试改成验证
// startWebsockify 本身能正确拉起并返回可用的 cmd/exited。
func TestStartWebsockify(t *testing.T) {
	root := t.TempDir()
	logFile := setupWebsockifyStub(t, root)

	cmd, exited, err := startWebsockify("16080", 5999)
	if err != nil {
		t.Fatalf("startWebsockify 应该成功: %v", err)
	}
	t.Cleanup(func() {
		if cmd != nil && cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	})
	if cmd == nil || cmd.Process == nil {
		t.Fatal("应该返回可用的 cmd")
	}
	if exited == nil {
		t.Fatal("应该返回 exited channel")
	}

	calls, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("桩程序应该被调用过一次: %v", err)
	}
	if string(calls) != "127.0.0.1:16080 127.0.0.1:5999\n" {
		t.Fatalf("桩程序应该收到 listen/target 两个参数，实际记录：%q", calls)
	}
}

// TestStartWebsockifyExitedChannelClosesOnProcessDeath 验证 exited channel
// 在进程真正退出后会被关闭——这是 actor.go 里"不重复调用 Wait()"设计的
// 基础保证：调用方（actor 派生的 watcher goroutine）只能读这个 channel，
// 不能自己再调一次 cmd.Wait()。
func TestStartWebsockifyExitedChannelClosesOnProcessDeath(t *testing.T) {
	root := t.TempDir()
	setupWebsockifyStub(t, root)

	cmd, exited, err := startWebsockify("16081", 5999)
	if err != nil {
		t.Fatalf("startWebsockify 应该成功: %v", err)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("杀死桩进程失败: %v", err)
	}

	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("进程被杀死后，exited channel 应该在合理时间内关闭")
	}
}

// TestStartWebsockifyFailsWhenProcessDiesDuringReadyWait 真实存在的坑
// （Codex review 指出）：固定端口已经被沙盒里别的不可信进程占了时，
// c.Start() 只是 fork+exec 成功，websockify 自己真正 bind 失败会异步
// 退出——旧实现只是睡一觉就无条件把这个（可能已经死了的）cmd 当成功
// 返回，actor 会把这个端口发布出去，/stream 拨号时可能连到了另一个
// 在这段窗口里抢先绑上同一个端口的不可信进程，把用户的输入/画面暴露
// 给它。验证：桩程序模拟"启动后很快自己退出"（bind 失败的真实行为），
// startWebsockify 应该返回错误，不能把一个已经死了的 cmd 当成功返回。
func TestStartWebsockifyFailsWhenProcessDiesDuringReadyWait(t *testing.T) {
	root := t.TempDir()
	stub := filepath.Join(root, "stub-websockify-dies.sh")
	writeExecutable(t, stub, "#!/bin/sh\nexit 1\n")
	websockifyBin = stub

	cmd, exited, err := startWebsockify("16082", 5999)
	if err == nil {
		t.Fatal("进程在就绪等待期间已经退出（模拟端口被占用导致 bind 失败），应该返回错误")
	}
	if cmd != nil || exited != nil {
		t.Fatal("失败时不应该返回可用的 cmd/exited，调用方不能误以为拿到了一个可用实例")
	}
}
