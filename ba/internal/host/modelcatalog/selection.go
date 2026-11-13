package modelcatalog

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

type SelectionError struct{ Model string }

func (e *SelectionError) Error() string {
	if e.Model == "" {
		return "没有可用于对话的模型，请检查模型设置"
	}
	return fmt.Sprintf("模型“%s”当前不可用，请重新选择", e.Model)
}

// ValidateSelection uses the same public IDs and availability as the picker.
// An empty implicit selection uses the catalogue default; explicit empty input
// is not a request to choose a different model.
func ValidateSelection(payload, model string, explicit bool) error {
	var catalog struct {
		Default string `json:"default"`
		Models  []struct {
			ID string `json:"id"`
		} `json:"models"`
		Unavailable          []string `json:"unavailableModelIds"`
		UnavailableProviders []string `json:"unavailableProviderIds"`
	}
	if err := json.Unmarshal([]byte(payload), &catalog); err != nil {
		return fmt.Errorf("decode model catalogue: %w", err)
	}
	if catalog.Models == nil {
		return errors.New("model catalogue has no models field")
	}
	model = strings.TrimSpace(model)
	if model == "" && !explicit {
		model = catalog.Default
		if model == "" && len(catalog.UnavailableProviders) > 0 {
			return errors.New("default model catalogue is unavailable")
		}
	}
	provider := "default"
	if prefix, _, qualified := strings.Cut(model, "::"); qualified {
		provider = prefix
	}
	for _, id := range catalog.UnavailableProviders {
		if id == provider {
			return errors.New("selected model provider catalogue is unavailable")
		}
	}
	for _, id := range catalog.Unavailable {
		if id == model {
			return &SelectionError{Model: model}
		}
	}
	if model != "" {
		for _, option := range catalog.Models {
			if option.ID == model {
				return nil
			}
		}
	}
	return &SelectionError{Model: model}
}
