//go:build !linux && !darwin

package sessions

import "os"

func cacheFileSystemIdentity(os.FileInfo) (device, inode uint64, changed int64, ok bool) {
	return 0, 0, 0, false
}
