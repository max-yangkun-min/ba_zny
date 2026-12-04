package server

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
)

var errAnonymousPersonalModel = errors.New("匿名会话无法使用个人模型，请选择平台模型")

// resolveCreateModel selects a model for a new session. Model input admission
// has a different contract since it also authorizes an existing binding.
func (h *RuntimeConfigHandler) resolveCreateModel(ctx context.Context, user, token string, request createSessionRequest) (string, error) {
	selected := strings.TrimSpace(derefString(request.Model))
	explicit := selected != ""
	if !explicit {
		preferred, _, err := h.prefs.Preference(ctx, user, "preferred_model")
		if err != nil {
			return "", err
		}
		selected = preferred
	}

	if selected != "" {
		personal, err := h.prefs.ValidatePersonalModel(ctx, user, selected)
		if err != nil {
			return "", err
		}
		if personal {
			if request.Anonymous {
				return "", errAnonymousPersonalModel
			}
			return selected, nil
		}
	}

	scope := modelScope(user, token)
	key, err := h.cacheKey(ctx, scope)
	if err != nil {
		return "", err
	}
	payload, err := h.catalog.FreshPayload(ctx, key, scope)
	if err != nil {
		return "", err
	}
	var catalog struct {
		Default string `json:"default"`
		Models  []struct {
			ID       string `json:"id"`
			Personal bool   `json:"personal"`
		} `json:"models"`
		UnavailableProviders []string `json:"unavailableProviderIds"`
	}
	if err := json.Unmarshal([]byte(payload), &catalog); err != nil {
		return "", err
	}
	if selected == "" {
		return catalog.Default, nil
	}
	for _, item := range catalog.Models {
		if item.ID == selected && !item.Personal {
			return selected, nil
		}
	}
	if !explicit && len(catalog.UnavailableProviders) != 0 {
		return "", &createModelUnavailableError{}
	}
	return "", &modelcatalog.SelectionError{Model: selected}
}

type createModelUnavailableError struct{}

func (*createModelUnavailableError) Error() string {
	return "模型服务暂时不可用，请稍后重试或重新选择模型"
}

func isCreateModelSelectionError(err error) bool {
	var selection *modelcatalog.SelectionError
	var unavailable *createModelUnavailableError
	var personal *userprefs.PersonalModelSelectionError
	return errors.Is(err, errAnonymousPersonalModel) || errors.As(err, &selection) ||
		errors.As(err, &unavailable) || errors.As(err, &personal)
}

// current_user is the startup model-auth default. Stored provider settings
// override it, including the default for the older one-provider shape.
func (h *RuntimeConfigHandler) createModelNeedsPAT(ctx context.Context, model string) (bool, error) {
	raw, exists, err := h.prefs.Preference(ctx, platformUserID, preferenceRuntimeModelConfig)
	if err != nil {
		return false, err
	}
	if !exists {
		return true, nil
	}
	var config struct {
		Mode      string `json:"auth_mode"`
		Providers map[string]struct {
			Mode string `json:"auth_mode"`
		} `json:"providers"`
	}
	if json.Unmarshal([]byte(raw), &config) != nil {
		return true, nil
	}
	provider, _, qualified := strings.Cut(model, "::")
	if !qualified {
		provider = "default"
	}
	mode := config.Mode
	if item, exists := config.Providers[provider]; exists {
		mode = item.Mode
	}
	return mode == "" || mode == "current_user", nil
}
