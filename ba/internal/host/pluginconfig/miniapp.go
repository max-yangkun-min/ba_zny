package pluginconfig

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// Miniapp secrets share the encrypted store but never a plugin account address.
// One row per key makes replacing/clearing independent keys atomic.
func miniappAddress(app, name string) (string, []byte) {
	id := "miniapp:" + app + ":" + name
	return id, []byte("miniapp-http/" + id)
}

type MiniappCredential struct {
	Value   string   `json:"value"`
	Origins []string `json:"origins"`
}

func (c MiniappCredential) Status(origins []string) string {
	if c.Value == "" {
		return "unfilled"
	}
	for _, origin := range origins {
		if !slices.Contains(c.Origins, origin) {
			return "changed"
		}
	}
	return "filled"
}
func (s *Store) MiniappSecret(ctx context.Context, app, name string) (MiniappCredential, error) {
	id, aad := miniappAddress(app, name)
	var value string
	err := s.DB.QueryRowContext(ctx, `SELECT ciphertext FROM plugin_configuration WHERE org_id='__miniapp__' AND owner_id='__miniapp__' AND plugin_id=$1 AND scope='global'`, id).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return MiniappCredential{}, nil
	}
	if err != nil {
		return MiniappCredential{}, err
	}
	raw, err := s.Keys.decrypt(value, aad)
	if err != nil {
		return MiniappCredential{}, err
	}
	var credential MiniappCredential
	if json.Unmarshal(raw, &credential) != nil {
		// Unbound ciphertext from before destination approval must never be sent.
		credential.Value = string(raw)
	}
	return credential, nil
}
func (s *Store) SetMiniappSecret(ctx context.Context, app, name, value string, origins []string) error {
	value = strings.TrimSpace(value)
	if len(value) > 8192 || strings.ContainsAny(value, "\r\n\x00") {
		return fmt.Errorf("密钥内容无效")
	}
	id, aad := miniappAddress(app, name)
	if value == "" {
		_, err := s.DB.ExecContext(ctx, `DELETE FROM plugin_configuration WHERE org_id='__miniapp__' AND owner_id='__miniapp__' AND plugin_id=$1 AND scope='global'`, id)
		return err
	}
	ciphertext, err := s.Keys.encrypt(mustMiniappJSON(MiniappCredential{Value: value, Origins: origins}), aad)
	if err != nil {
		return err
	}
	_, err = s.DB.ExecContext(ctx, `INSERT INTO plugin_configuration(org_id,owner_id,plugin_id,scope,ciphertext,revision,status) VALUES('__miniapp__','__miniapp__',$1,'global',$2,1,'ready') ON CONFLICT(org_id,owner_id,plugin_id,scope) DO UPDATE SET ciphertext=excluded.ciphertext,revision=plugin_configuration.revision+1`, id, ciphertext)
	return err
}

func mustMiniappJSON(c MiniappCredential) []byte { raw, _ := json.Marshal(c); return raw }
