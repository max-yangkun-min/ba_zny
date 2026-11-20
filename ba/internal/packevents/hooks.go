package packevents

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/packstate"
)

const HookRequestsPerMinute = 60

var ErrHookUnauthorized = errors.New("接入密钥无效或风格未启用")
var ErrHookRateLimited = errors.New("消息过于频繁，请稍后再试")

func hookHash(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// RotateHookKey returns the random secret once; only its digest is persisted.
func (s Store) RotateHookKey(ctx context.Context, user, name string) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	key := base64.RawURLEncoding.EncodeToString(raw)
	err := s.Write(ctx, user, name, func(q packstate.SQL) error {
		if _, err := s.enabled(ctx, q, user, name); err != nil {
			return err
		}
		_, err := q.ExecContext(ctx, s.Bind(`INSERT INTO pack_hook_key(user_id,pack,key_hash,minute,requests) VALUES(?,?,?,0,0) ON CONFLICT(user_id,pack) DO UPDATE SET key_hash=excluded.key_hash,minute=0,requests=0`), user, name, hookHash(key))
		return err
	})
	if err != nil {
		return "", err
	}
	return key, nil
}

func (s Store) HasHookKey(ctx context.Context, user, name string) (bool, error) {
	if _, err := s.enabled(ctx, s.DB, user, name); err != nil {
		return false, err
	}
	var exists int
	err := s.DB.QueryRowContext(ctx, s.Bind(`SELECT 1 FROM pack_hook_key WHERE user_id=? AND pack=?`), user, name).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// AdmitHook authenticates and checks the current key again under the account pack
// lock. Rotation and rate limits hold across gateway replicas. No payload identity
// participates in ownership. Invalid credentials never insert an event.
func (s Store) AdmitHook(ctx context.Context, name, key, dedupe, kind string, payload json.RawMessage) (Event, error) {
	return s.admitHookAtMinute(ctx, name, key, dedupe, kind, payload, time.Now().Unix()/60)
}

func (s Store) admitHookAtMinute(ctx context.Context, name, key, dedupe, kind string, payload json.RawMessage, now int64) (Event, error) {
	var event Event
	if len(key) != 43 {
		return event, ErrHookUnauthorized
	}
	hash := hookHash(key)
	var user string
	err := s.DB.QueryRowContext(ctx, s.Bind(`SELECT user_id FROM pack_hook_key WHERE pack=? AND key_hash=?`), name, hash).Scan(&user)
	if errors.Is(err, sql.ErrNoRows) {
		return event, ErrHookUnauthorized
	}
	if err != nil {
		return event, err
	}
	limited := false
	err = s.Write(ctx, user, name, func(q packstate.SQL) error {
		var stored string
		var minute int64
		var count int
		if err := q.QueryRowContext(ctx, s.Bind(`SELECT key_hash,minute,requests FROM pack_hook_key WHERE user_id=? AND pack=?`), user, name).Scan(&stored, &minute, &count); err != nil {
			return err
		}
		if subtle.ConstantTimeCompare([]byte(stored), []byte(hash)) != 1 {
			return ErrHookUnauthorized
		}
		if _, err := s.enabled(ctx, q, user, name); errors.Is(err, ErrUnavailable) {
			return ErrHookUnauthorized
		} else if err != nil {
			return err
		}
		if minute != now {
			minute, count = now, 0
		}
		if count >= HookRequestsPerMinute {
			limited = true
			return nil
		}
		if err := validateEvent(dedupe, kind, payload); err != nil {
			return err
		}
		var err error
		event, err = s.admit(ctx, q, user, name, dedupe, kind, payload)
		if err != nil {
			return err
		}
		_, err = q.ExecContext(ctx, s.Bind(`UPDATE pack_hook_key SET minute=?,requests=? WHERE user_id=? AND pack=?`), minute, count+1, user, name)
		return err
	})
	if err == nil && limited {
		return event, ErrHookRateLimited
	}
	return event, err
}

// CheckHookKey keeps all authentication failures uniform before decoding bodies.
// AdmitHook repeats validation under the write lock, so rotation cannot race it.
func (s Store) CheckHookKey(ctx context.Context, name, key string) error {
	if len(key) != 43 {
		return ErrHookUnauthorized
	}
	var user string
	err := s.DB.QueryRowContext(ctx, s.Bind(`SELECT user_id FROM pack_hook_key WHERE pack=? AND key_hash=?`), name, hookHash(key)).Scan(&user)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrHookUnauthorized
	}
	if err != nil {
		return err
	}
	if _, err = s.enabled(ctx, s.DB, user, name); errors.Is(err, ErrUnavailable) {
		return ErrHookUnauthorized
	}
	return err
}
