//go:build !windows

package daemon

import (
	"fmt"
	"os"
)

func swapBinary(staged, target string) error {
	if err := os.Rename(staged, target); err != nil {
		return fmt.Errorf("替换二进制失败：%w", err)
	}
	return nil
}
