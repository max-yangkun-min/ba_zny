package server

import (
	"context"
	"net/http"
)

// canManageUnit is the only authority check for unit-level writes.
func (h *unitHandler) canManageUnit(ctx context.Context, r *http.Request) (bool, error) {
	if h.admin == nil || h.admin.identity == nil {
		return false, nil
	}
	id, claims, err := h.admin.identity(ctx, r)
	if err != nil {
		return false, err
	}
	return h.admin.admin(ctx, id, claims)
}
