//go:build linux

package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

func listCaptureWindows() ([]captureWindow, error) {
	if strings.TrimSpace(os.Getenv("DISPLAY")) == "" {
		return nil, errors.New("未检测到 DISPLAY；无界面 Linux 需要先用 Xvfb/Xdummy 启动图形会话")
	}
	if _, err := exec.LookPath("wmctrl"); err != nil {
		return nil, errors.New("缺少 wmctrl，无法列出 X11 窗口；请安装 wmctrl")
	}
	cmd := exec.Command("wmctrl", "-lGpx")
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("列出 X11 窗口失败: %w", err)
	}
	var windows []captureWindow
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 8 {
			continue
		}
		id64, err := strconv.ParseInt(fields[0], 0, 64)
		if err != nil {
			continue
		}
		x, _ := strconv.Atoi(fields[2])
		y, _ := strconv.Atoi(fields[3])
		width, _ := strconv.Atoi(fields[4])
		height, _ := strconv.Atoi(fields[5])
		app := fields[6]
		title := strings.Join(fields[7:], " ")
		if width <= 0 || height <= 0 {
			continue
		}
		windows = append(windows, captureWindow{
			ID:      int(id64),
			App:     app,
			Title:   title,
			X:       x,
			Y:       y,
			Width:   width,
			Height:  height,
			Visible: true,
		})
	}
	sort.SliceStable(windows, func(i, j int) bool {
		if windows[i].App == windows[j].App {
			return windows[i].ID < windows[j].ID
		}
		return windows[i].App < windows[j].App
	})
	return windows, nil
}

func captureWindowPNG(ctx context.Context, windowID int) ([]byte, error) {
	if _, err := exec.LookPath("import"); err != nil {
		return nil, errors.New("缺少 import(ImageMagick)，无法捕获 X11 窗口；请安装 imagemagick")
	}
	dir, err := os.MkdirTemp("", "blade-capture-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "frame.png")
	cmd := exec.CommandContext(ctx, "import", "-window", fmt.Sprintf("0x%x", windowID), path)
	if output, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("捕获 X11 窗口失败: %s", strings.TrimSpace(string(output)))
	}
	return os.ReadFile(path)
}
