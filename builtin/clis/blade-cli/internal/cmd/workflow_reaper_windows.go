//go:build windows

package cmd

func armGroupReaper(pgid int, cgroupDir string) (disarm func()) {
	return func() {}
}
