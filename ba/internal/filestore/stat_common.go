package filestore

import (
	"os"
	"strconv"
)

// fallbackVersion is modification time plus size, in nanoseconds, for platforms
// where no inode change time is available.
func fallbackVersion(info os.FileInfo) string {
	return strconv.FormatInt(info.ModTime().UnixNano(), 10) + "." + strconv.FormatInt(info.Size(), 10)
}

func itoa(value int64) string { return strconv.FormatInt(value, 10) }
