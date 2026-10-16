//go:build !blade_dev

package license

import "time"

func devUnlocked(time.Time) bool { return false }
