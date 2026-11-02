package execution

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func newID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value[:])
}

// Open creates a lazy BSS environment; preparation supplies the exact node binding.
func Open(spec serverapi.RunSpec, api *serverapi.Client) (Environment, error) {
	if spec.SandboxServiceSpec == nil || api == nil {
		return nil, errors.New("BSS sandbox specification and preparation client are required")
	}
	environment := newSandboxServiceEnvironment(*spec.SandboxServiceSpec)
	environment.prepare = func(ctx context.Context) (serverapi.PreparedSandbox, error) {
		return api.PrepareSandbox(ctx, serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID})
	}
	return environment, nil
}

type resultUnknown struct{ cause error }

func (e resultUnknown) Error() string { return e.cause.Error() }
func (e resultUnknown) Is(target error) bool {
	return target == ErrResultUnknown || errors.Is(e.cause, target)
}
