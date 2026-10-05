//go:build windows

package sandbox

import (
	"context"
	"errors"
	"os"
)

func acquireUserLock(context.Context, string) (*os.File, error) {
	return nil, errors.New("用户沙盒需要 Linux Docker 宿主")
}
