package userprefs

import "context"

const PersonalModelPrefix = "personal::"

// PersonalModels exposes metadata only. Model credentials stay in the personalmodels
// credential authority and are never read by the gateway catalog.
type PersonalModel struct {
	ID    string
	Model string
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
	var owned bool
	err := s.DB.QueryRowContext(ctx, s.query(`
		SELECT EXISTS (
			SELECT 1
			FROM sessions AS s
			JOIN personal_models AS m ON m.user_id = s.user_id
			WHERE s.id = ? AND s.user_id = ? AND m.id = ?
		)`), sessionID, userID, modelID).Scan(&owned)
	return owned, err
}
