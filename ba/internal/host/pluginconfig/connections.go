package pluginconfig

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

type Connection struct {
	Status         string         `json:"status"`
	Revision       int64          `json:"revision"`
	AccountLabel   string         `json:"account_label"`
	VerifiedAt     string         `json:"verified_at"`
	Digest         string         `json:"-"`
	ConfigRevision int64          `json:"-"`
	State          map[string]any `json:"-"`
}

func connectionAAD(id Identity, plugin string) []byte {
	data, _ := json.Marshal([]string{id.OrgID, id.UserID, plugin, "connection"})
	return data
}

func (s *Store) ReadConnection(ctx context.Context, id Identity, plugin string) (*Connection, error) {
	if id.UserID == "" || plugin == "" {
		return nil, ErrForbidden
	}
	out := &Connection{Status: "disconnected", State: map[string]any{}}
	var org, ciphertext string
	err := s.DB.QueryRowContext(ctx, `SELECT org_id,package_digest,config_revision,revision,status,state_ciphertext,account_label,verified_at FROM connector_connection WHERE owner_id=$1 AND connector_id=$2`, id.UserID, plugin).Scan(
		&org, &out.Digest, &out.ConfigRevision, &out.Revision, &out.Status, &ciphertext, &out.AccountLabel, &out.VerifiedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	if org != id.OrgID {
		out.Status, out.AccountLabel, out.VerifiedAt = "disconnected", "", ""
		return out, nil
	}
	if ciphertext != "" {
		raw, err := s.Keys.decrypt(ciphertext, connectionAAD(id, plugin))
		if err != nil {
			return nil, err
		}
		if json.Unmarshal(raw, &out.State) != nil {
			return nil, ErrRestore
		}
	}
	return out, nil
}

// Begin revokes the old connection before any network work. The primary key is
// (user, connector), so changing an account never creates another connection.
func (s *Store) BeginConnection(ctx context.Context, id Identity, plugin, digest string, configRevision int64) (*Connection, error) {
	if id.UserID == "" || plugin == "" || digest == "" {
		return nil, ErrContract
	}
	_, err := s.DB.ExecContext(ctx, `INSERT INTO connector_connection(owner_id,connector_id,org_id,package_digest,config_revision,revision,status,state_ciphertext,account_label,verified_at) VALUES($1,$2,$3,$4,$5,1,'auth_required','','','') ON CONFLICT(owner_id,connector_id) DO UPDATE SET org_id=excluded.org_id,package_digest=excluded.package_digest,config_revision=excluded.config_revision,revision=connector_connection.revision+1,status='auth_required',state_ciphertext='',account_label='',verified_at=''`, id.UserID, plugin, id.OrgID, digest, configRevision)
	if err != nil {
		return nil, err
	}
	return s.ReadConnection(ctx, id, plugin)
}

// Save uses a revision check and the current configuration version. A result
// from before reconnect/configuration changes cannot resurrect old credentials.
func (s *Store) SaveConnection(ctx context.Context, id Identity, plugin string, current *Connection, state map[string]any, account string, verify bool) error {
	if state == nil {
		state = current.State
	}
	raw, err := json.Marshal(state)
	if err != nil || len(raw) > 256<<10 {
		return ErrContract
	}
	ciphertext, err := s.Keys.encrypt(raw, connectionAAD(id, plugin))
	if err != nil {
		return err
	}
	status, verified := current.Status, current.VerifiedAt
	if verify {
		status, verified = "connected", time.Now().UTC().Format(time.RFC3339)
	} else {
		account = current.AccountLabel
	}
	result, err := s.DB.ExecContext(ctx, `UPDATE connector_connection SET state_ciphertext=$1,status=$2,account_label=$3,verified_at=$4,revision=revision+1 WHERE owner_id=$5 AND connector_id=$6 AND org_id=$7 AND revision=$8 AND package_digest=$9 AND config_revision=$10 AND (EXISTS(SELECT 1 FROM plugin_configuration WHERE org_id=$7 AND owner_id=$5 AND plugin_id=$6 AND scope='personal' AND revision=$10) OR ($10=0 AND NOT EXISTS(SELECT 1 FROM plugin_configuration WHERE org_id=$7 AND owner_id=$5 AND plugin_id=$6 AND scope='personal')))`, ciphertext, status, account, verified, id.UserID, plugin, id.OrgID, current.Revision, current.Digest, current.ConfigRevision)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count == 0 {
		return ErrConflict
	}
	return nil
}

func (s *Store) ExpireConnection(ctx context.Context, id Identity, plugin string, revision int64) error {
	_, err := s.DB.ExecContext(ctx, `UPDATE connector_connection SET status='auth_required',state_ciphertext='',account_label='',revision=revision+1 WHERE owner_id=$1 AND connector_id=$2 AND org_id=$3 AND revision=$4`, id.UserID, plugin, id.OrgID, revision)
	return err
}

func (s *Store) ClearConnection(ctx context.Context, id Identity, plugin string) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Keep a revision tombstone so a delayed call cannot match a recreated row.
	if _, err = tx.ExecContext(ctx, `UPDATE connector_connection SET status='disconnected',state_ciphertext='',account_label='',verified_at='',revision=revision+1 WHERE owner_id=$1 AND connector_id=$2`, id.UserID, plugin); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM plugin_configuration WHERE owner_id=$1 AND plugin_id=$2 AND scope='personal'`, id.UserID, plugin); err != nil {
		return err
	}
	return tx.Commit()
}
