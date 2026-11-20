package userprefs

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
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
