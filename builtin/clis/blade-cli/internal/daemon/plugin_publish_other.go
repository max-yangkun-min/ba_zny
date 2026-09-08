//go:build !windows

package daemon

import "fmt"

// Non-Windows daemons retain the existing descriptor-based publisher. This RPC
// exists for Windows, where Python cannot safely use descriptor-relative IO.
func publishPluginSafely(params publishPluginParams) error {
	return fmt.Errorf("safe plugin publication is only available on Windows daemons")
}
