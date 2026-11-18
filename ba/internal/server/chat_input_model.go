package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

// Authorization happens before this check. Existing receipts must still reach
// the store's immutable-intent comparison even after a model has been removed.
func (q queueBusiness) checkNewInputModel(ctx context.Context, identity socketiogateway.Identity, sid, request string, model *string) (map[string]any, error) {
	if q.validateModel == nil {
		return nil, nil
	}
	if request != "" {
		previous, err := q.store.Prepared(ctx, sid, request)
		if err != nil {
			return nil, err
		}
		if previous.Status == "accepted" {
			return nil, nil
		}
	}
	if err := q.validateModel(ctx, identity, sid, model); err != nil {
		var selection *modelcatalog.SelectionError
		if errors.As(err, &selection) {
			return map[string]any{"ok": false, "status": "rejected", "code": "model_unavailable", "message": selection.Error()}, nil
		}
		return map[string]any{"ok": false, "status": "error", "code": "model_catalog_unavailable", "message": "暂时无法核验所选模型，原消息已保留，请重试"}, nil
	}
	return nil, nil
}

func (h *RuntimeConfigHandler) inputModelValidator(reader *sessions.Reader) func(context.Context, socketiogateway.Identity, string, *string) error {
	return func(ctx context.Context, identity socketiogateway.Identity, sid string, selected *string) error {
		model := ""
		explicit := selected != nil && strings.TrimSpace(*selected) != ""
		if explicit {
			model = *selected
		} else {
			row, err := reader.Get(ctx, sid)
			if err != nil {
				return err
			}
			if row != nil && row.Model != nil {
				model = *row.Model
			}
		}
		model = strings.TrimSpace(model)
		// Personal credentials belong to the session owner. Anonymous sessions
		// must not inherit the creator's personal models. Membership is read from
		// the owner's saved model configuration rather than a name prefix, so it
		// follows providers being added or removed.
		personal, personalErr := h.prefs.UsesPersonalModel(ctx, identity.UserID, model)
		if personalErr != nil {
			return personalErr
		}
		if personal {
			if identity.UserID == "" || sessioncap.SessionID(identity.UserID) != "" {
				return &modelcatalog.SelectionError{Model: model}
			}
			owned, err := h.prefs.SessionUsesOwnedPersonalModel(ctx, sid, identity.UserID, model)
			if err != nil {
				return err
			}
			if !owned {
				return &modelcatalog.SelectionError{Model: model}
			}
			return nil
		}
		user, token, err := h.inputModelIdentity(ctx, identity, sid)
		if err != nil {
			return err
		}
		return h.validateInputModel(ctx, user, token, model, explicit)
	}
}

// Only model admission may use the creator's credentials. Session authorization
// has already succeeded; tools and the caller retain the anonymous capability.
func (h *RuntimeConfigHandler) inputModelIdentity(ctx context.Context, identity socketiogateway.Identity, sid string) (string, string, error) {
	anonymousID := sessioncap.SessionID(identity.UserID)
	if anonymousID == "" {
		return identity.UserID, identity.Token, nil
	}
	if anonymousID != sid {
		return "", "", errors.New("anonymous model session mismatch")
	}
	// Match api_keys.ApiKeyStore.first_active_v3_plaintext exactly: nonrevoked,
	// non-NULL plaintext and v3 prefix; managed first, then newest created_at.
	// There is no expiry predicate or additional tie-breaker in that authority.
	// A single Go read avoids an extra Python RPC and observes revocation before
	// every cache hit. $N and CASE WHEN boolean work in SQLite and PostgreSQL.
	var creator string
	var token sql.NullString
	err := h.prefs.DB.QueryRowContext(ctx, `SELECT a.created_by,
  (SELECT k.plaintext FROM user_api_keys k WHERE k.user_id=a.created_by
   AND k.revoked_at IS NULL AND k.plaintext IS NOT NULL AND k.key_prefix='sk-blade-v3-'
   ORDER BY CASE WHEN k.managed THEN 0 ELSE 1 END, k.created_at DESC LIMIT 1)
  FROM anonymous_sessions a JOIN sessions s ON s.id=a.session_id
  WHERE a.session_id=$1 AND s.user_id=$2`, sid, identity.UserID).Scan(&creator, &token)
	if err != nil {
		return "", "", err
	}
	value := token.String
	if !strings.HasPrefix(value, "sk-blade-v3-") {
		value = ""
	}
	return creator, value, nil
}
