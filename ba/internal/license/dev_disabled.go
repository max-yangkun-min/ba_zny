//go:build !blade_dev

package license

import "time"

// Production builds contain no unlock parser, public key or environment path.
func devUnlocked(time.Time) bool { return false }
