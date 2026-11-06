package sessionmcp

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

type ManagedConnector struct {
	Rules     func(context.Context, string, string) ([]ConnectorRule, error)
	Admission func(context.Context, pluginconfig.Identity, Admission, Purpose) (Admission, error)
	CheckTool func(context.Context, pluginconfig.Identity, string, map[string]any) error
}

func (s *Store) PrepareManagedInvocation(ctx context.Context, id Identity, a Admission, tool string, args map[string]any) (Admission, error) {
	managed, ok := s.managedConnector(a)
	if !ok || managed.CheckTool == nil {
		return a, nil
	}
	org, _, err := s.owner(ctx, id)
	if err != nil {
		return a, err
	}
	if err := managed.CheckTool(ctx, pluginconfig.Identity{OrgID: org, UserID: id.UserID}, tool, args); err != nil {
		return a, err
	}
	return a, nil
}

func (s *Store) managedConnector(a Admission) (ManagedConnector, bool) {
	managed, ok := s.ManagedConnectors[a.Plugin]
	return managed, ok && a.Connector != nil && a.Connector.Authorization != nil && (a.Connector.Authorization.Type == "device" || a.Connector.Authorization.Type == "managed")
}
