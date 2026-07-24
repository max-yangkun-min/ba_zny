//go:build !darwin || !cgo

package cmd

import "github.com/so2liu/blade-agent/cli/internal/client"

func listCaptureWindows() ([]captureWindow, error) {
	return nil, client.NewInputError("请在 daemon 运行时会话中执行 blade capture list，以读取对应机器的运行窗口")
}
