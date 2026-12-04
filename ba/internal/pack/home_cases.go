package pack

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
)

const caseLibraryPreference = "operations.case_library"

// RemoveHomeCase publishes a catalog revision and removes its unit reference
// together. The caller computes the new catalog from exactly the observed value.
func (s *Store) RemoveHomeCase(ctx context.Context, id string, expected *string, value string) (bool, error) {
	changed := false
	err := s.write(ctx, PlatformUser, func(q queryer) error {
		var result sql.Result
		var err error
		if expected == nil {
			result, err = q.ExecContext(ctx, "INSERT INTO user_preferences (user_id,key,value,updated_at) VALUES ("+
				s.bind(1)+","+s.bind(2)+","+s.bind(3)+",CURRENT_TIMESTAMP) ON CONFLICT (user_id,key) DO NOTHING",
				PlatformUser, caseLibraryPreference, value)
		} else {
			result, err = q.ExecContext(ctx, "UPDATE user_preferences SET value="+s.bind(1)+", updated_at=CURRENT_TIMESTAMP WHERE user_id="+
				s.bind(2)+" AND key="+s.bind(3)+" AND value="+s.bind(4), value, PlatformUser, caseLibraryPreference, *expected)
		}
		if err = checkUpdated(result, err); err != nil {
			if errors.Is(err, ErrNotFound) {
				return ErrConflict
			}
			return err
		}
		p, err := s.unitInstall(ctx, q)
		if err != nil {
			return err
		}
		home := p.Manifest.Home
		if home == nil || !slices.Contains(home.Cases, id) {
			return nil
		}
		copy := *home
		copy.Cases = slices.DeleteFunc(slices.Clone(home.Cases), func(caseID string) bool { return caseID == id })
		p.Manifest.Home = &copy
		raw, err := json.Marshal(p.Manifest)
		if err != nil {
			return err
		}
		if err := s.savePlatform(ctx, q, "unit", raw, nil); err != nil {
			return err
		}
		changed = true
		return nil
	})
	return changed && err == nil, err
}
