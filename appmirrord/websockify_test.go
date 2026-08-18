package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// setupWebsockifyStub 把 websockifyBin 换成一个只记录调用参数、然后常驻的桩程序，
// 测试结束自动清理状态。
func setupWebsockifyStub(t *testing.T, root string) (logFile string) {
	t.Helper()
	logFile = filepath.Join(root, "websockify-calls.log")
	stub := filepath.Join(root, "stub-websockify.sh")
	writeExecutable(t, stub, "#!/bin/sh\necho \"$@\" >> \""+logFile+"\"\nsleep 300\n")
	websockifyBin = stub
	t.Cleanup(func() {
		websockifyMu.Lock()
		if websockifyCmd != nil && websockifyCmd.Process != nil {
			_ = websockifyCmd.Process.Kill()
		}
		websockifyCmd = nil
		websockifyMu.Unlock()
	})
	return logFile
}

func TestEnsureWebsockifyIdempotent(t *testing.T) {
	root := t.TempDir()
	logFile := setupWebsockifyStub(t, root)
	websockifyPort = "16080"

	if err := ensureWebsockify(); err != nil {
		t.Fatalf("首次 ensureWebsockify 应该成功: %v", err)
	}
	websockifyMu.Lock()
	firstPID := websockifyCmd.Process.Pid
	websockifyMu.Unlock()

	if err := ensureWebsockify(); err != nil {
		t.Fatalf("重复 ensureWebsockify 应该成功: %v", err)
	}
	websockifyMu.Lock()
	secondPID := websockifyCmd.Process.Pid
	websockifyMu.Unlock()
	if secondPID != firstPID {
		t.Fatalf("重复调用不应该拉起第二个 websockify 进程: first=%d second=%d", firstPID, secondPID)
	}

	calls, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("桩程序应该被调用过一次: %v", err)
	}
	lines := 0
	for _, b := range calls {
		if b == '\n' {
			lines++
		}
	}
	if lines != 1 {
		t.Fatalf("桩程序应该只被拉起一次（幂等），实际记录了 %d 次调用: %s", lines, calls)
	}
}

func TestEnsureWebsockifySelfHealsAfterCrash(t *testing.T) {
	root := t.TempDir()
	logFile := setupWebsockifyStub(t, root)
	websockifyPort = "16081"

	if err := ensureWebsockify(); err != nil {
		t.Fatalf("首次 ensureWebsockify 应该成功: %v", err)
	}
	websockifyMu.Lock()
	firstPID := websockifyCmd.Process.Pid
	proc := websockifyCmd.Process
	websockifyMu.Unlock()

	if err := proc.Kill(); err != nil {
		t.Fatalf("杀死桩进程失败: %v", err)
	}
	// 等收尸 goroutine 跑完（cmd.Wait 返回后清空 websockifyCmd），
	// 而不是固定 sleep 猜时间。
	deadline := time.Now().Add(2 * time.Second)
	for {
		websockifyMu.Lock()
		dead := websockifyCmd == nil
		websockifyMu.Unlock()
		if dead {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("等待桩进程被收尸超时，websockifyCmd 一直没被清空")
		}
		time.Sleep(10 * time.Millisecond)
	}

	if err := ensureWebsockify(); err != nil {
		t.Fatalf("崩溃后重新 ensureWebsockify 应该成功自愈: %v", err)
	}
	websockifyMu.Lock()
	secondPID := websockifyCmd.Process.Pid
	websockifyMu.Unlock()
	if secondPID == firstPID {
		t.Fatal("自愈应该拉起一个新进程，而不是复用已经死掉的 pid")
	}

	calls, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatalf("桩程序应该被调用过: %v", err)
	}
	lines := 0
	for _, b := range calls {
		if b == '\n' {
			lines++
		}
	}
	if lines != 2 {
		t.Fatalf("崩溃前 1 次 + 自愈后 1 次，应该记录 2 次调用，实际 %d 次: %s", lines, calls)
	}
}

func TestRfbPort(t *testing.T) {
	orig := displayNum
	t.Cleanup(func() { displayNum = orig })

	displayNum = "99"
	if got := rfbPort(); got != 5999 {
		t.Fatalf("rfbPort() = %d, want 5999", got)
	}
	displayNum = "not-a-number"
	if got := rfbPort(); got != 5999 {
		t.Fatalf("非法 displayNum 应该回退到 99 号 display 的换算结果, got %d", got)
	}
}
