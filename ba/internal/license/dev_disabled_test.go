//go:build !blade_dev

package license

import (
	"testing"
	"time"
)

func TestProductionBuildHasNoUnlock(t *testing.T) {
	t.Setenv("BLADE_ENV", "development")
	t.Setenv("BLADE_DEV_LICENSE_UNLOCK", "bdlu2.payload.signature")
	if devUnlocked(time.Now()) {
		t.Fatal("production binary includes developer bypass")
	}
}
