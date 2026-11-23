package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
)

type daemonRegistration struct {
	id, label string
	paths     []string
	runtimes  []map[string]any
}

func daemonLabel(host string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		switch r {
		case '/', '\\':
			return '-'
		case ' ':
			return r
		default:
			if unicode.IsPrint(r) {
				return r
			}
			return -1
		}
	}, host))
}

func daemonNow() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000000+00:00") }

func (d *daemonChannel) upsert(ctx context.Context, user, machine string, q url.Values) (daemonRegistration, error) {
	var result daemonRegistration
	var oldHost sql.NullString
	err := d.db.QueryRowContext(ctx, `SELECT id,label,hostname FROM daemon_instances WHERE user_id=$1 AND machine_id=$2`, user, machine).Scan(&result.id, &result.label, &oldHost)
	optional := func(key string) any {
		if q.Has(key) {
			return q.Get(key)
		}
		return nil
	}
	host := q.Get("hostname")
	now := daemonNow()
	switch {
	case errors.Is(err, sql.ErrNoRows):
		result.id = "dmi_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
		result.label = firstNonEmpty(daemonLabel(host), machine)
		_, err = d.db.ExecContext(ctx, `INSERT INTO daemon_instances
			(id,user_id,machine_id,label,hostname,os,arch,blade_home,workspace,daemon_version,created_at,last_seen_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, result.id, user, machine, result.label, optional("hostname"), optional("os"), optional("arch"), optional("blade_home"), optional("workspace"), optional("daemon_version"), now, now)
	case err == nil:
		var label any
		if q.Has("hostname") && (oldHost.String == "" || result.label == daemonLabel(oldHost.String)) {
			label = firstNonEmpty(daemonLabel(host), host)
		}
		_, err = d.db.ExecContext(ctx, `UPDATE daemon_instances SET label=CASE WHEN label=$1 THEN COALESCE($2,label) ELSE label END,hostname=COALESCE($3,hostname),
			os=COALESCE($4,os),arch=COALESCE($5,arch),blade_home=COALESCE($6,blade_home),workspace=COALESCE($7,workspace),
			daemon_version=COALESCE($8,daemon_version),last_seen_at=$9 WHERE id=$10`, result.label, label, optional("hostname"), optional("os"), optional("arch"), optional("blade_home"), optional("workspace"), optional("daemon_version"), now, result.id)
	}
	if err != nil {
		return result, err
	}
	var paths, runtimes string
	err = d.db.QueryRowContext(ctx, `SELECT label,allowed_paths,agent_runtimes FROM daemon_instances WHERE id=$1`, result.id).Scan(&result.label, &paths, &runtimes)
	if json.Unmarshal([]byte(paths), &result.paths) != nil || len(result.paths) == 0 {
		result.paths = []string{"~/"}
	}
	if json.Unmarshal([]byte(runtimes), &result.runtimes) != nil || result.runtimes == nil {
		result.runtimes = []map[string]any{}
	}
	return result, err
}

func (d *daemonChannel) persistCurrentFrame(c *daemonConnection, frame daemonFrame) error {
	d.stateMu.Lock()
	defer d.stateMu.Unlock()
	if d.connection(c.id) != c {
		return nil
	}
	ctx, cancel := context.WithTimeout(d.ctx, 5*time.Second)
	defer cancel()
	if frame.Type == "pong" {
		_, err := d.db.ExecContext(ctx, "UPDATE daemon_instances SET last_seen_at=$1 WHERE id=$2", daemonNow(), c.id)
		return err
	}
	if frame.Runtimes == nil {
		return nil
	}
	var raw string
	if err := d.db.QueryRowContext(ctx, "SELECT agent_runtimes FROM daemon_instances WHERE id=$1", c.id).Scan(&raw); err != nil {
		return err
	}
	var previous []map[string]any
	_ = json.Unmarshal([]byte(raw), &previous)
	runtimes := make([]map[string]any, 0, len(previous)+len(frame.Runtimes))
	index := make(map[string]int)
	add := func(id string, runtime map[string]any) {
		if i, ok := index[id]; ok {
			runtimes[i] = runtime
		} else {
			index[id] = len(runtimes)
			runtimes = append(runtimes, runtime)
		}
	}
	for _, old := range previous {
		if id := runtimeString(old, "id"); id != "" {
			old["status"] = "unavailable"
			add(id, old)
		}
	}
	for _, runtime := range frame.Runtimes {
		id, provider := runtimeString(runtime, "id"), runtimeString(runtime, "provider")
		if id == "" || provider == "" {
			continue
		}
		capabilities := map[string]bool{}
		if values, ok := runtime["capabilities"].(map[string]any); ok {
			for key, value := range values {
				switch v := value.(type) {
				case bool:
					capabilities[key] = v
				case string:
					capabilities[key] = v != ""
				case float64:
					capabilities[key] = v != 0
				case []any:
					capabilities[key] = len(v) != 0
				case map[string]any:
					capabilities[key] = len(v) != 0
				default:
					capabilities[key] = false
				}
			}
		}
		normalized := map[string]any{
			"id": id, "provider": provider, "protocol": runtimeString(runtime, "protocol"),
			"display_name": firstNonEmpty(runtimeString(runtime, "display_name"), provider),
			"version":      runtimeString(runtime, "version"), "status": firstNonEmpty(runtimeString(runtime, "status"), "ready"),
			"capabilities": capabilities, "diagnostic": nil,
		}
		if diagnostic := runtimeString(runtime, "diagnostic"); diagnostic != "" {
			normalized["diagnostic"] = diagnostic
		}
		add(id, normalized)
	}
	encoded, err := json.Marshal(runtimes)
	if err != nil {
		return err
	}
	_, err = d.db.ExecContext(ctx, "UPDATE daemon_instances SET agent_runtimes=$1 WHERE id=$2", string(encoded), c.id)
	return err
}

func runtimeString(value map[string]any, key string) string {
	s, _ := value[key].(string)
	return strings.TrimSpace(s)
}
