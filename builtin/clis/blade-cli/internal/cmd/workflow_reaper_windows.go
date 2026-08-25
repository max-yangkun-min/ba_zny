//go:build windows

package cmd

// Windows daemon 不在支持范围(设计 §3.6),只保证编译。
func armGroupReaper(pgid int, cgroupDir string) (disarm func()) {
	return func() {}
}
