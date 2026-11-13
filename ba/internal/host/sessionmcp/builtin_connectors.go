package sessionmcp

import (
	"context"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

type BuiltinConnectorSpec struct {
	Name               string
	Slug               string
	Server             string
	UnavailableMessage string
}

func LookupBuiltinConnector(nameOrSlug string) (BuiltinConnectorSpec, bool) {
	switch nameOrSlug {
	case pluginconfig.FallbackEmailName, "fallback-email":
		return BuiltinConnectorSpec{
			Name:               pluginconfig.FallbackEmailName,
			Slug:               "fallback-email",
			Server:             "mail",
			UnavailableMessage: "平台邮箱未启用",
		}, true
	}
	return BuiltinConnectorSpec{}, false
}

func BuiltinConnectorAllowsServer(source, slug, serverName string) bool {
	if source != "builtin" {
		return false
	}
	spec, ok := LookupBuiltinConnector(slug)
	return ok && (serverName == "" || spec.Server == serverName)
}

func (s *Store) ConnectorAvailable(ctx context.Context, name string) bool {
	spec, ok := LookupBuiltinConnector(name)
	if !ok {
		return true
	}
	switch spec.Name {
	case pluginconfig.FallbackEmailName:
		return s.FallbackEmail != nil && s.FallbackEmail.Available(ctx)
	default:
		return false
	}
}
