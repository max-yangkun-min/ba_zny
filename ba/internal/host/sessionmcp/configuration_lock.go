package sessionmcp

import "github.com/blade-hq/blade-agent/ba/internal/host/sessions"

func (s *Store) lockSessionMCP(id Identity) (func(), error) {
	return sessions.LockConfiguration(s.Workspace, id.SessionID)
}
