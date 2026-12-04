package execution

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/filestore"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func newID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value[:])
}

// Open creates the environment a run's spec asks for.
//
// Lazy in both cases: nothing connects until the first tool call, so a
// conversation that only talks to the model never touches a container or the
// file service.
func Open(spec serverapi.RunSpec, api *serverapi.Client) (Environment, error) {
	if spec.FileServiceSpec != nil {
		if spec.SandboxServiceSpec != nil {
			return nil, errors.New("run spec names both a sandbox and a file service")
		}
		return openLite(*spec.FileServiceSpec)
	}
	if spec.SandboxServiceSpec == nil || api == nil {
		return nil, errors.New("BSS sandbox specification and preparation client are required")
	}
	environment := newSandboxServiceEnvironment(*spec.SandboxServiceSpec)
	environment.prepare = func(ctx context.Context) (serverapi.PreparedSandbox, error) {
		return api.PrepareSandbox(ctx, serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID})
	}
	return environment, nil
}

// LiteFiles resolves the file backend for one user.
//
// It is a package variable rather than a parameter because the tool dispatcher
// creates environments through the same one-argument Open the sandbox runner
// uses; the lite process sets it once at start-up. Keeping the address and
// credential out of the spec means a session record never carries them.
var LiteFiles func(userID string) (Files, error)

// openLite builds the environment a lite session runs against.
func openLite(spec serverapi.FileServiceSpec) (Environment, error) {
	backend, err := liteFiles(spec.UserID)
	if err != nil {
		return nil, err
	}
	environment, err := NewLite(backend)
	if err != nil {
		return nil, err
	}
	if root := strings.TrimSpace(spec.Root); root != "" {
		if lite, ok := environment.(*liteEnvironment); ok {
			lite.root = "/" + strings.Trim(root, "/")
		}
	}
	return environment, nil
}

// liteFiles returns the configured backend, or one that talks to the file
// service when BLADE_FILE_SERVICE_URL is set.
//
// The fallback keeps the split deployment working: a runner that reaches a file
// service over the network and a runner that owns the files in-process expose the
// same interface, so nothing above this point depends on which one a deployment
// chose.
func liteFiles(userID string) (Files, error) {
	if LiteFiles != nil {
		return LiteFiles(userID)
	}
	baseURL := strings.TrimSpace(os.Getenv("BLADE_FILE_SERVICE_URL"))
	if baseURL == "" {
		return nil, errors.New("no local file backend and BLADE_FILE_SERVICE_URL is not set")
	}
	return filestore.New(baseURL, userID, strings.TrimSpace(os.Getenv("BLADE_FILE_SERVICE_TOKEN")))
}

type resultUnknown struct{ cause error }

func (e resultUnknown) Error() string { return e.cause.Error() }
func (e resultUnknown) Is(target error) bool {
	return target == ErrResultUnknown || errors.Is(e.cause, target)
}
