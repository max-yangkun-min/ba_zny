//go:build !windows

package daemon

import (
	"fmt"
	"os"
)

// swapBinary 用新文件覆盖旧的。
//
// Unix 上可以直接 rename 覆盖正在运行的可执行文件：运行中的进程持有的是旧 inode，
// 换个名字指向新 inode 不影响它继续跑，重启之后才用上新的。
func swapBinary(staged, target string) error {
	if err := os.Rename(staged, target); err != nil {
		return fmt.Errorf("替换二进制失败：%w", err)
	}
	return nil
}
