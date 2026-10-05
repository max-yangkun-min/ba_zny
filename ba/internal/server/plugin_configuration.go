package server

import (
	"context"
	"errors"
	"fmt"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
)

type pluginConfigurationProvider struct{ store *pluginconfig.Store }

func (p pluginConfigurationProvider) Load(ctx context.Context, org, user, plugin, root string) (sessionmcp.Configuration, error) {
	if p.store == nil {
		return sessionmcp.Configuration{}, errors.New("插件配置服务暂时不可用")
	}
	contract, err := pluginconfig.LoadContract(root)
	if err != nil {
		return sessionmcp.Configuration{}, err
	}
	values, err := p.store.LoadInvocationConfig(ctx, pluginconfig.Identity{OrgID: org, UserID: user}, plugin, contract)
	if errors.Is(err, pluginconfig.ErrRequired) {
		return sessionmcp.Configuration{Status: "required"}, nil
	}
	if err != nil {
		return sessionmcp.Configuration{}, err
	}
	out := sessionmcp.Configuration{GlobalRevision: values.GlobalRevision, PersonalRevision: values.PersonalRevision, Env: values.GlobalEnv, Credentials: values.Credentials, Status: values.AuthStatus}
	if out.Status == "login_required" {
		out.Status = "required"
	}
	if contract != nil {
		for name, field := range contract.Fields {
			if !field.Secret {
				continue
			}
			if field.Scope == "global" {
				if value := values.GlobalEnv[field.Env]; value != "" {
					out.Sensitive = append(out.Sensitive, value)
				}
			} else if value := values.Credentials[name]; value != nil {
				out.Sensitive = append(out.Sensitive, secretStrings(value)...)
			}
		}
	}
	return out, nil
}

// A secret field may itself contain an object or array. Redact its values,
// rather than only the Go formatting of the complete object.
func secretStrings(value any) []string {
	switch v := value.(type) {
	case map[string]any:
		var out []string
		for _, child := range v {
			out = append(out, secretStrings(child)...)
		}
		return out
	case []any:
		var out []string
		for _, child := range v {
			out = append(out, secretStrings(child)...)
		}
		return out
	case string:
		return []string{v}
	case nil:
		return nil
	default:
		return []string{fmt.Sprint(v)}
	}
}

func (p pluginConfigurationProvider) Expire(ctx context.Context, org, user, plugin string, revision int64) error {
	if p.store == nil {
		return errors.New("插件配置服务暂时不可用")
	}
	return p.store.MarkAuthFailure(ctx, pluginconfig.Identity{OrgID: org, UserID: user}, plugin, revision, true, map[string]any{pluginconfig.Namespace + "/auth": map[string]any{"status": "login_required"}})
}
