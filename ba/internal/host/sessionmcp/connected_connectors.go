package sessionmcp

import (
	"context"
	"errors"
	"slices"
	"strconv"
)

// ConnectedConnectors returns only public descriptions of currently usable
// connectors. It reads local packages and account state, never starts MCP.
func (s *Store) ConnectedConnectors(ctx context.Context, id Identity) ([]Entry, error) {
	org, selected, err := s.owner(ctx, id)
	if err != nil {
		return nil, err
	}
	return s.connectedConnectors(ctx, id, org, selected)
}

func (s *Store) connectedConnectors(ctx context.Context, id Identity, org string, selected []string) ([]Entry, error) {
	entries := []Entry{}
	if s.Local == nil || s.Connections == nil {
		return entries, nil
	}
	// Resolve only connected account records, not every installed package.
	rows, err := s.DB.QueryContext(ctx, `SELECT connector_id FROM connector_connection WHERE owner_id=`+s.bind(1)+` AND org_id=`+s.bind(2)+` AND status='connected' ORDER BY connector_id LIMIT `+strconv.Itoa(maxConnectorEntries+1), id.UserID, org)
	if err != nil {
		return nil, err
	}
	var names []string
	count := 0
	for rows.Next() {
		count++
		if count > maxConnectorEntries {
			rows.Close()
			return nil, errConnectorBudget
		}
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return nil, err
		}
		if IsLocalConnector(name) {
			names = append(names, name)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	budget := newConnectorBudget()
	for _, name := range names {
		item, err := s.Local.resolveWithBudget(ctx, id.UserID, name, budget)
		if errors.Is(err, errConnectorBudget) {
			return nil, err
		}
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		sources, err := s.pluginSourcesFromPackage(ctx, id, name, org, AgentPurpose, item.Root, item.Digest, item.Package)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue // Missing/changed packages are no longer usable.
		}
		for _, source := range sources {
			if source.Connector != nil && source.Status == "可用" {
				// Entity mentions keep their existing explicit-selection semantics.
				entities := slices.Contains(selected, name) && source.Mentions != nil && source.Context != nil && source.Mentions.Server == source.Server && source.Context.Server == source.Server
				description := ""
				if source.Guide != nil {
					description = source.Guide.Description
				}
				entries = append(entries, Entry{Rules: source.RuleGroups, GuideDescription: description, ID: source.ID, Description: source.Description, DisplayName: source.DisplayName, Status: source.Status, Entities: entities, PublicBinding: source.PublicBinding, IsolateDiscoveryFailure: source.IsolateDiscoveryFailure})
			}
		}
	}
	return entries, nil
}

// A catalog read must not turn a stale connected flag into tool visibility.
func (s *Store) connectedCatalog(ctx context.Context, id Identity, plugin, org string) error {
	sources, err := s.pluginSources(ctx, id, plugin, org, AgentPurpose)
	if err != nil {
		return err
	}
	for _, source := range sources {
		if source.Connector != nil && source.Status == "可用" {
			return nil
		}
	}
	return domainError("请先连接并验证账号")
}
