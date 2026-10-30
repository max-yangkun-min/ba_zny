package server

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"strconv"
)

func managedConnectorAdmission(broker *managedconnectors.Broker) func(context.Context, pluginconfig.Identity, sessionmcp.Admission, sessionmcp.Purpose) (sessionmcp.Admission, error) {
	return func(ctx context.Context, id pluginconfig.Identity, admitted sessionmcp.Admission, purpose sessionmcp.Purpose) (sessionmcp.Admission, error) {
		endpoint, token, connectionID, revision, err := broker.Routing(ctx, id, purpose == sessionmcp.CatalogPurpose)
		if err != nil {
			return admitted, err
		}
		admitted.Transport, admitted.URL, admitted.BearerToken = "streamable-http", endpoint, token
		admitted.CredentialRevision = strconv.FormatInt(revision, 10)
		binding, err := broker.PublicBinding(ctx, id)
		if err != nil {
			return admitted, err
		}
		admitted.PublicBinding = &sessionmcp.PublicBinding{ConnectionID: binding.ConnectionID, AppID: binding.AppID, AccountLabel: binding.AccountLabel}
		if purpose != sessionmcp.ConnectionPurpose {
			tools, err := broker.Tools(ctx, id)
			if err != nil {
				return admitted, err
			}
			if tools != nil {
				admitted.IncludeTools = tools
			}
		}
		admitted.FixedArguments = map[string]any{"connection_id": connectionID}
		admitted.DeploymentEndpoint = true
		admitted.ExpandedToolCatalog = true
		admitted.ManagedArtifactFiles = true
		admitted.IsolateDiscoveryFailure = true
		admitted.Sensitive = append(admitted.Sensitive, token)
		return admitted, nil
	}
}
