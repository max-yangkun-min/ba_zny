package execution

import (
	"context"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
)

// MCPBinding pins the BSS runtime to the already prepared instance.
type MCPBinding struct {
	Runtime *RuntimeBinding `json:"-"`
}

func (binding MCPBinding) dial(ctx context.Context) (*Client, error) {
	if binding.Runtime != nil {
		return DialBSSRuntime(ctx, *binding.Runtime)
	}
	return nil, ErrDisconnected
}

func PreparedSandboxMCPBinding(prepared serverapi.PreparedSandbox) (MCPBinding, error) {
	return preparedMCPBinding(prepared.Spec, prepared.Route, prepared.ContainerID)
}

func preparedMCPBinding(spec serverapi.SandboxServiceSpec, route sandboxcluster.Route, container string) (MCPBinding, error) {
	if container == "" || spec.UserID == "" || route.GRPCEndpoint == "" || route.ServiceToken == "" {
		return MCPBinding{}, errors.New("prepared sandbox runtime binding is incomplete")
	}
	kind := bsspb.RuntimeSandboxKind_RUNTIME_SANDBOX_KIND_DEFAULT
	if spec.TemporaryTaskID != "" {
		kind = bsspb.RuntimeSandboxKind_RUNTIME_SANDBOX_KIND_TEMPORARY
	} else if value := strings.TrimSpace(spec.SandboxType); value != "" && value != "default" {
		return MCPBinding{}, errors.New("unsupported prepared sandbox runtime type")
	}
	return MCPBinding{Runtime: &RuntimeBinding{Route: route, Open: &bsspb.RuntimeOpen{ProtocolVersion: 1, UserId: spec.UserID, ContainerId: container, NodeId: route.NodeID, Generation: route.Generation, SandboxType: kind, TaskId: spec.TemporaryTaskID}}}, nil
}

// CodeModeBinding never resolves placement a second time after id() has pinned
// the execution environment. Component startup and readiness belong to BSS.
func CodeModeBinding(ctx context.Context, environment Environment) (MCPBinding, error) {
	if bound, ok := environment.(*sandboxServiceEnvironment); ok {
		container, _, preparedToken, err := bound.id(ctx)
		if err != nil {
			return MCPBinding{}, err
		}
		bound.routeMu.Lock()
		route := bound.route
		bound.routeMu.Unlock()
		// Standalone service mode keeps its original process credential; clustered
		// prepared routes already carry the authoritative per-node credential.
		if route.ServiceToken == "" {
			if route.NodeID != "" {
				return MCPBinding{}, errors.New("prepared cluster runtime credential is unavailable")
			}
			route.ServiceToken = preparedToken
		}
		return preparedMCPBinding(bound.spec, route, container)
	}
	return MCPBinding{}, ErrDisconnected
}
