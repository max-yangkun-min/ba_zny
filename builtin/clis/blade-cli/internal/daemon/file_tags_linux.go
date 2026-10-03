package daemon

import (
	"encoding/json"
	"errors"

	"golang.org/x/sys/unix"
)

// Sandbox Write supplies normalized tags. Untagged writes (including Edit and
// native-daemon calls) leave existing metadata alone.
func setFileTags(path string, tags []string) error {
	if len(tags) == 0 {
		return nil
	}
	payload, err := json.Marshal(tags)
	if err != nil {
		return err
	}
	for _, name := range []string{"user.blade_agent.tags", "com.blade-agent.tags"} {
		err = unix.Setxattr(path, name, payload, 0)
		if err == nil {
			return nil
		}
		// Match host.file_tags: unavailable metadata is optional, unexpected
		// filesystem errors remain visible.
		if !errors.Is(err, unix.EACCES) && !errors.Is(err, unix.ENOENT) &&
			!errors.Is(err, unix.ENOTSUP) && !errors.Is(err, unix.EPERM) && !errors.Is(err, unix.EOPNOTSUPP) {
			return err
		}
	}
	return nil
}
