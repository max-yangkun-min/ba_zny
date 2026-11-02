package daemon

import (
	"encoding/json"
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

func setOpenFileTags(file *os.File, tags []string) error {
	if len(tags) == 0 {
		return nil
	}
	payload, err := json.Marshal(tags)
	if err != nil {
		return err
	}
	for _, name := range []string{"user.blade_agent.tags", "com.blade-agent.tags"} {
		err = unix.Fsetxattr(int(file.Fd()), name, payload, 0)
		if err == nil {
			return nil
		}
		if !errors.Is(err, unix.EACCES) && !errors.Is(err, unix.ENOENT) &&
			!errors.Is(err, unix.ENOTSUP) && !errors.Is(err, unix.EPERM) && !errors.Is(err, unix.EOPNOTSUPP) {
			return err
		}
	}
	return nil
}
