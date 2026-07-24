//go:build (!darwin && !linux && !windows) || (darwin && !cgo)

package daemon

import (
	"context"
	"errors"
)

func listCaptureWindows() ([]captureWindow, error) {
	return nil, errors.New("当前系统暂不支持 capture；macOS 需要带 cgo 构建，Linux 支持 X11，Windows 支持登录桌面会话")
}

func captureWindowPNG(ctx context.Context, windowID int) ([]byte, error) {
	return nil, errors.New("当前系统暂不支持 capture")
}
