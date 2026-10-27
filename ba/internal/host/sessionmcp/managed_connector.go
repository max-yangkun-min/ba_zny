package sessionmcp

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

func (s *Store) PrepareManagedInvocation(ctx context.Context, id Identity, a Admission, tool string, args map[string]any) (Admission, error) {
	if a.Plugin != s.ManagedConnector || s.ManagedToolCheck == nil {
		return a, nil
	}
	org, _, err := s.owner(ctx, id)
	if err != nil {
		return a, err
	}
	if err := s.ManagedToolCheck(ctx, pluginconfig.Identity{OrgID: org, UserID: id.UserID}, tool, args); err != nil {
		return a, err
	}
	return a, nil
}
