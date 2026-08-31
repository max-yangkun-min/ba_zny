package daemon

import (
	"fmt"
	"os"
)

// swapBinary 用新文件替换旧的。
//
// Windows **不允许覆盖正在运行的 exe**，所以先把当前这个改名挪开，再把新的移入
// 原位。改名是允许的（句柄仍然指向同一个文件），进程可以继续跑到重启。
//
// 挪开的那份留在 .old：下次启动时清理。这里不删是因为它正被自己占用着。
func swapBinary(staged, target string) error {
	backup := target + backupSuffix
	os.Remove(backup) // 上一次升级留下的，此时已经没人占用
	if err := os.Rename(target, backup); err != nil {
		return fmt.Errorf("挪开正在运行的二进制失败：%w", err)
	}
	if err := os.Rename(staged, target); err != nil {
		// 尽力还原，否则这台机器上就没有可执行文件了
		_ = os.Rename(backup, target)
		return fmt.Errorf("替换二进制失败：%w", err)
	}
	return nil
}
