package server

import (
	"context"
	"database/sql"
	"math"
	"sort"
	"time"
)

// Keep this policy aligned with MemoryStore._EVICTION_LIMIT and _evict_locked.
// It is per exact user_id (NULL is its own bucket), across scopes and record
// types. Disabled rows neither compete for the limit nor get deleted.
const finalizationMemoryLimit = 100

func evictFinalizationMemories(ctx context.Context, tx *sql.Tx, pg bool, userID *string, now time.Time) error {
	condition := "user_id IS NULL"
	var args []any
	if userID != nil {
		condition = "user_id=" + sqlBind(pg, 1)
		args = append(args, *userID)
	}
	condition += " AND disabled=FALSE"
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM memories WHERE `+condition, args...).Scan(&count); err != nil {
		return err
	}
	if count <= finalizationMemoryLimit {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT id,hit_count,last_hit_at,created_at FROM memories WHERE `+condition, args...)
	if err != nil {
		return err
	}
	type candidate struct {
		id    int64
		score float64
	}
	candidates := make([]candidate, 0, count)
	for rows.Next() {
		var id int64
		var hits sql.NullInt64
		var last sql.NullString
		var created string
		if err = rows.Scan(&id, &hits, &last, &created); err != nil {
			rows.Close()
			return err
		}
		score, scoreErr := finalizationMemoryScore(hits.Int64, last, created, now)
		if scoreErr != nil {
			rows.Close()
			return scoreErr
		}
		candidates = append(candidates, candidate{id, score})
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	// Python sorted is stable; equal scores retain the database's input order.
	sort.SliceStable(candidates, func(i, j int) bool { return candidates[i].score > candidates[j].score })
	for _, row := range candidates[min(finalizationMemoryLimit, len(candidates)):] {
		if _, err = tx.ExecContext(ctx, `DELETE FROM memories WHERE id=`+sqlBind(pg, 1)+` AND disabled=FALSE`, row.id); err != nil {
			return err
		}
	}
	return nil
}

func finalizationMemoryScore(hits int64, last sql.NullString, created string, now time.Time) (float64, error) {
	createdAt, err := time.Parse(time.RFC3339Nano, created)
	if err != nil {
		return 0, err
	}
	ageDays := now.Sub(createdAt).Hours() / 24
	hit := math.Min(float64(hits), 5) / 5 * 0.4
	if !last.Valid {
		return hit + (1-math.Min(ageDays, 90)/90)*0.6, nil
	}
	lastAt, err := time.Parse(time.RFC3339Nano, last.String)
	if err != nil {
		return 0, err
	}
	recencyDays := now.Sub(lastAt).Hours() / 24
	return hit + (1-math.Min(recencyDays, 30)/30)*0.35 + (1-math.Min(ageDays, 90)/90)*0.25, nil
}
