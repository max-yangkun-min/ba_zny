package userprefs

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

const RuntimeModelConfigKey = "llm.runtime_config"

func (s *Store) UsesPersonalModel(ctx context.Context, userID, modelID string) (bool, error) {
	if userID == "" || modelID == "" {
		return false, nil
	}
	var raw sql.NullString
	err := s.DB.QueryRowContext(ctx, s.query(
		`SELECT value FROM user_preferences WHERE user_id=? AND "key"=?`),
		userID, RuntimeModelConfigKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var payload struct {
		ModelOverrides map[string]struct {
			ConfigID string `json:"config_id"`
		} `json:"model_overrides"`
	}
	if !raw.Valid || json.Unmarshal([]byte(raw.String), &payload) != nil {
		return false, nil
	}
	for routeID, item := range payload.ModelOverrides {
		if routeID == modelID || item.ConfigID == modelID {
			return true, nil
		}
	}
	return false, nil
}

func (s *Store) SessionUsesOwnedPersonalModel(ctx context.Context, sessionID, userID, modelID string) (bool, error) {
	owned, err := s.UsesPersonalModel(ctx, userID, modelID)
	if err != nil || !owned {
		return false, err
	}
	var owner string
	err = s.DB.QueryRowContext(ctx, s.query(
		`SELECT user_id FROM sessions WHERE id = ?`), sessionID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return owner == userID, err
}

// PersonalModelSelectionError is specific to a saved personal model.
type PersonalModelSelectionError struct{ MissingKey bool }

func (e *PersonalModelSelectionError) Error() string {
	if e.MissingKey {
		return "这个模型还没有填写 API 密钥，请在设置 → 我的模型 里补充"
	}
	return "个人模型不可用，请重新选择"
}

// ValidatePersonalModel matches the provider checks performed when Python
// selects a model for a new conversation. A platform model returns false.
func (s *Store) ValidatePersonalModel(ctx context.Context, userID, modelID string) (bool, error) {
	raw, ok, err := s.Preference(ctx, userID, RuntimeModelConfigKey)
	if err != nil || !ok {
		return false, err
	}
	var config struct {
		Providers map[string]struct {
			Enabled *bool  `json:"enabled"`
			Mode    string `json:"auth_mode"`
			Key     string `json:"encrypted_api_key"`
		} `json:"providers"`
		Overrides map[string]json.RawMessage `json:"model_overrides"`
	}
	if json.Unmarshal([]byte(raw), &config) != nil {
		return false, nil
	}
	item, owned := config.Overrides[modelID]
	if !owned || len(item) == 0 || item[0] != '{' {
		return false, nil
	}
	providerID, _, qualified := strings.Cut(modelID, "::")
	if !qualified {
		providerID = "default"
	}
	provider, found := config.Providers[providerID]
	if !found || provider.Enabled != nil && !*provider.Enabled {
		return true, &PersonalModelSelectionError{}
	}
	if provider.Mode != "none" && strings.TrimSpace(provider.Key) == "" {
		return true, &PersonalModelSelectionError{MissingKey: true}
	}
	return true, nil
}
