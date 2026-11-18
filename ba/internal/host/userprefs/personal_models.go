package userprefs

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// runtimeModelConfigKey matches server/src/blade_agent/server/runtime_model_config.py.
const runtimeModelConfigKey = "llm.runtime_config"

// PersonalModels exposes metadata only. Model credentials stay in the personalmodels
// credential authority and are never read by the gateway catalog.
type PersonalModel struct {
	ID    string
	Model string
}

// personalModelIDsOf returns the model route ids in one user's saved model
// configuration. A user's providers live in user_preferences under
// llm.runtime_config, the same record Python's user-level routes write.
func (s *Store) personalModelIDsOf(ctx context.Context, userID string) (map[string]bool, error) {
	var raw sql.NullString
	err := s.DB.QueryRowContext(ctx, s.query(
		`SELECT value FROM user_preferences WHERE user_id=? AND "key"=?`),
		userID, runtimeModelConfigKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) || !raw.Valid || raw.String == "" {
		return map[string]bool{}, nil
	}
	if err != nil {
		return nil, err
	}
	var payload struct {
		ModelOverrides map[string]struct {
			ConfigID string `json:"config_id"`
			ModelID  string `json:"model_id"`
		} `json:"model_overrides"`
	}
	if json.Unmarshal([]byte(raw.String), &payload) != nil {
		return map[string]bool{}, nil
	}
	ids := make(map[string]bool, len(payload.ModelOverrides))
	for routeID, item := range payload.ModelOverrides {
		ids[routeID] = true
		if item.ConfigID != "" {
			ids[item.ConfigID] = true
		}
	}
	return ids, nil
}

func (s *Store) PersonalModels(ctx context.Context, userID string) ([]PersonalModel, error) {
	rows, err := s.DB.QueryContext(ctx, s.query(
		"SELECT id, model FROM personal_models WHERE user_id=? ORDER BY model, id"), userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var result []PersonalModel
	for rows.Next() {
		var model PersonalModel
		if err := rows.Scan(&model.ID, &model.Model); err != nil {
			return nil, err
		}
		result = append(result, model)
	}
	return result, rows.Err()
}

func (s *Store) SessionUsesOwnedPersonalModel(ctx context.Context, sessionID, userID, modelID string) (bool, error) {
	ids, err := s.personalModelIDsOf(ctx, userID)
	if err != nil || !ids[modelID] {
		return false, err
	}
	var owner string
	err = s.DB.QueryRowContext(ctx, s.query(
		`SELECT user_id FROM sessions WHERE id = ?`), sessionID).Scan(&owner)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return false, err
	}
	return owner == userID, nil
}

// UsesPersonalModel reports whether the model id belongs to this user's saved
// configuration, regardless of which session references it.
func (s *Store) UsesPersonalModel(ctx context.Context, userID, modelID string) (bool, error) {
	if userID == "" || modelID == "" {
		return false, nil
	}
	ids, err := s.personalModelIDsOf(ctx, userID)
	if err != nil {
		return false, err
	}
	return ids[modelID], nil
}
