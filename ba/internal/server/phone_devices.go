package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

const phoneDevicesPath = "/api/phone/devices"

type phoneDevice struct {
	ID            string  `json:"id"`
	Label         string  `json:"label"`
	MachineID     string  `json:"machine_id"`
	OS            string  `json:"os"`
	Arch          *string `json:"arch"`
	Hostname      *string `json:"hostname"`
	DaemonVersion *string `json:"daemon_version"`
	CreatedAt     string  `json:"created_at"`
	LastSeenAt    *string `json:"last_seen_at"`
	Online        bool    `json:"online"`
}

func (d *daemonChannel) phoneDevices(w http.ResponseWriter, r *http.Request) {
	user, ok := auth.UserIDFromContext(r.Context())
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	phones, err := d.listPhones(ctx, user)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			writeJSONError(w, http.StatusGatewayTimeout, "phone device storage query timed out")
		} else {
			writeJSONError(w, http.StatusServiceUnavailable, "phone device storage is unavailable")
		}
		return
	}

	d.mu.Lock()
	for i := range phones {
		phones[i].Online = d.connections[phones[i].ID] != nil
	}
	d.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"phones": phones})
}

func (d *daemonChannel) listPhones(ctx context.Context, user string) ([]phoneDevice, error) {
	rows, err := d.db.QueryContext(ctx, `SELECT id,label,machine_id,COALESCE(os,''),arch,hostname,
		daemon_version,created_at,last_seen_at FROM daemon_instances
		WHERE user_id=$1 ORDER BY created_at,id`, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	phones := make([]phoneDevice, 0)
	for rows.Next() {
		var phone phoneDevice
		if err := rows.Scan(&phone.ID, &phone.Label, &phone.MachineID, &phone.OS, &phone.Arch,
			&phone.Hostname, &phone.DaemonVersion, &phone.CreatedAt, &phone.LastSeenAt); err != nil {
			return nil, err
		}
		const android = "android"
		if len(phone.OS) >= len(android) && strings.EqualFold(phone.OS[:len(android)], android) {
			phones = append(phones, phone)
		}
	}
	return phones, rows.Err()
}
