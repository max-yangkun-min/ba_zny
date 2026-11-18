// Package personalmodels owns user model credentials and their destination.
package personalmodels

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"

	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
)

const Prefix = "personal::"
const Unavailable = "个人模型不可用，请重新选择"

var ErrUnavailable = errors.New(Unavailable)

type Model struct {
	ID            string `json:"id"`
	BaseURL       string `json:"base_url"`
	Model         string `json:"model"`
	ContextWindow int    `json:"context_window"`
}
type Store struct {
	prefs  *userprefs.Store
	cipher cipher.AEAD
}

func New(prefs *userprefs.Store, serviceKey []byte) (*Store, error) {
	key, err := hkdf.Key(sha256.New, serviceKey, nil, "blade-agent/personal-model-key/v1", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	return &Store{prefs: prefs, cipher: aead}, err
}
func binding(user string, m Model) []byte {
	b, _ := json.Marshal([]string{user, m.ID, m.BaseURL, m.Model})
	return b
}
func (s *Store) seal(user string, m Model, key string) ([]byte, error) {
	nonce := make([]byte, s.cipher.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return s.cipher.Seal(nonce, nonce, []byte(key), binding(user, m)), nil
}

// PostgreSQL and SQLite both accept numbered placeholders.
func (s *Store) List(ctx context.Context, user string) ([]Model, error) {
	rows, err := s.prefs.DB.QueryContext(ctx, "SELECT id,base_url,model,context_window FROM personal_models WHERE user_id=$1 ORDER BY model,id", user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []Model{}
	for rows.Next() {
		var m Model
		if err := rows.Scan(&m.ID, &m.BaseURL, &m.Model, &m.ContextWindow); err != nil {
			return nil, err
		}
		result = append(result, m)
	}
	return result, rows.Err()
}
func (s *Store) Get(ctx context.Context, user, id string) (Model, error) {
	var m Model
	err := s.prefs.DB.QueryRowContext(ctx, "SELECT id,base_url,model,context_window FROM personal_models WHERE user_id=$1 AND id=$2", user, id).Scan(&m.ID, &m.BaseURL, &m.Model, &m.ContextWindow)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrUnavailable
	}
	return m, err
}
func (s *Store) Create(ctx context.Context, user string, m Model, key string) (Model, error) {
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return m, err
	}
	m.ID = Prefix + hex.EncodeToString(id)
	encrypted, err := s.seal(user, m, key)
	if err != nil {
		return m, err
	}
	_, err = s.prefs.DB.ExecContext(ctx, "INSERT INTO personal_models(user_id,id,base_url,model,encrypted_key,context_window) VALUES($1,$2,$3,$4,$5,$6)", user, m.ID, m.BaseURL, m.Model, encrypted, m.ContextWindow)
	return m, err
}
func (s *Store) Update(ctx context.Context, user, id string, key *string, window *int) (Model, error) {
	m, err := s.Get(ctx, user, id)
	if err != nil {
		return m, err
	}
	var result sql.Result
	if key != nil {
		encrypted, e := s.seal(user, m, *key)
		if e != nil {
			return m, e
		}
		result, err = s.prefs.DB.ExecContext(ctx, "UPDATE personal_models SET encrypted_key=$1 WHERE user_id=$2 AND id=$3", encrypted, user, id)
	} else {
		m.ContextWindow = *window
		result, err = s.prefs.DB.ExecContext(ctx, "UPDATE personal_models SET context_window=$1 WHERE user_id=$2 AND id=$3", *window, user, id)
	}
	if err != nil {
		return m, err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		err = ErrUnavailable
	}
	return m, err
}
// ChangeDestination re-seals the stored credential for a new service address.
//
// The address is part of the authentication data, so changing it invalidates the
// ciphertext: the key has to be decrypted with the old binding and sealed again
// with the new one. Without this, editing a provider's address left requests
// going to the previous destination.
func (s *Store) ChangeDestination(ctx context.Context, user, id, baseURL string) error {
	m, key, err := s.Resolve(ctx, user, id)
	if err != nil {
		return err
	}
	base, err := NormalizeURL(baseURL)
	if err != nil {
		return err
	}
	if m.BaseURL == base {
		return nil
	}
	updated := Model{ID: m.ID, BaseURL: base, Model: m.Model, ContextWindow: m.ContextWindow}
	encrypted, err := s.seal(user, updated, key)
	if err != nil {
		return err
	}
	result, err := s.prefs.DB.ExecContext(ctx,
		"UPDATE personal_models SET base_url=$1, encrypted_key=$2 WHERE user_id=$3 AND id=$4",
		base, encrypted, user, id)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		return ErrUnavailable
	}
	return nil
}

// RotateKey replaces the credential of a provider that already exists.
//
// The address and model name are kept as they are: they belong to the record the
// current destination was sealed against, and rewriting them from a caller that
// only knows the new key would move the provider somewhere nobody asked for.
func (s *Store) RotateKey(ctx context.Context, user, id, key string) error {
	existing, _, err := s.Resolve(ctx, user, id)
	if err != nil {
		return err
	}
	encrypted, err := s.seal(user, existing, key)
	if err != nil {
		return err
	}
	result, err := s.prefs.DB.ExecContext(ctx,
		"UPDATE personal_models SET encrypted_key=$1 WHERE user_id=$2 AND id=$3",
		encrypted, user, id)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		return ErrUnavailable
	}
	return nil
}

// UpsertKey stores the credential for one provider, creating the record when it
// does not exist yet.
//
// Model configuration lives in the user's own settings record, so this table is
// only the encrypted credential. BaseURL and Model still take part in the
// authentication data (see binding), so the caller must supply them on create;
// they describe the service the key belongs to.
func (s *Store) UpsertKey(ctx context.Context, user string, m Model, key string) (Model, error) {
	if existing, err := s.Get(ctx, user, m.ID); err == nil {
		encrypted, e := s.seal(user, existing, key)
		if e != nil {
			return existing, e
		}
		_, e = s.prefs.DB.ExecContext(ctx,
			"UPDATE personal_models SET encrypted_key=$1 WHERE user_id=$2 AND id=$3",
			encrypted, user, m.ID)
		return existing, e
	} else if !errors.Is(err, ErrUnavailable) {
		return m, err
	}
	encrypted, err := s.seal(user, m, key)
	if err != nil {
		return m, err
	}
	_, err = s.prefs.DB.ExecContext(ctx,
		"INSERT INTO personal_models(user_id,id,base_url,model,encrypted_key,context_window) VALUES($1,$2,$3,$4,$5,$6)",
		user, m.ID, m.BaseURL, m.Model, encrypted, m.ContextWindow)
	return m, err
}

func (s *Store) Delete(ctx context.Context, user, id string) error {
	tx, err := s.prefs.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, "DELETE FROM personal_models WHERE user_id=$1 AND id=$2", user, id)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrUnavailable
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM user_preferences WHERE user_id=$1 AND "key"='preferred_model' AND value=$2`, user, id); err != nil {
		return err
	}
	return tx.Commit()
}
func (s *Store) Resolve(ctx context.Context, user, id string) (Model, string, error) {
	var m Model
	var encrypted []byte
	err := s.prefs.DB.QueryRowContext(ctx, "SELECT id,base_url,model,context_window,encrypted_key FROM personal_models WHERE user_id=$1 AND id=$2", user, id).Scan(&m.ID, &m.BaseURL, &m.Model, &m.ContextWindow, &encrypted)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrUnavailable
	}
	if err != nil {
		return m, "", err
	}
	if len(encrypted) < s.cipher.NonceSize() {
		return m, "", errors.New("invalid personal model credential")
	}
	key, err := s.cipher.Open(nil, encrypted[:s.cipher.NonceSize()], encrypted[s.cipher.NonceSize():], binding(user, m))
	return m, string(key), err
}
