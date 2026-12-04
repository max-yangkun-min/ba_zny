package execution

import (
	"github.com/blade-hq/blade-agent/ba/internal/filestore"
)

// Both backends serve the same interface, so the environment cannot depend on
// which one a deployment chose.
var (
	_ Files = (*filestore.Store)(nil)
	_ Files = (*filestore.Client)(nil)
)
