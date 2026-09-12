// Package sandboxports answers which published host ports belong to a user's
// sandbox. It is read-only: allocation and release stay with the Python pool
// until the sandbox migration, and the Go gateway never creates schema.
package sandboxports

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
)

// Store reads sandbox_port_pool. The table is partitioned by host: a row only
// describes a port published on the machine that allocated it.
type Store struct {
	DB         *sql.DB
	PostgreSQL bool
	// HostID identifies this machine. Empty means "resolve it the way Python
	// does"; see ResolveHostID.
	HostID string
}

func NewStore(database *sql.DB, postgres bool) *Store {
	return &Store{DB: database, PostgreSQL: postgres, HostID: ResolveHostID()}
}

// ResolveHostID mirrors blade_agent.host.db.get_host_id. A multi-host
// deployment configures a stable BLADE_AGENT_HOST_ID per machine; a single-host
// deployment leaves it empty and uses the hostname. Getting this wrong does not
// fail loudly — it silently makes every port look like it belongs to another
// machine, and every preview request becomes a 403.
func ResolveHostID() string {
	if configured := strings.TrimSpace(os.Getenv("BLADE_AGENT_HOST_ID")); configured != "" {
		return configured
	}
	host, err := os.Hostname()
	if err != nil {
		return ""
	}
	return host
}

func (s *Store) query(q string) string {
	if !s.PostgreSQL {
		return q
	}
	n := 0
	var out strings.Builder
	for _, r := range q {
		if r == '?' {
			n++
			fmt.Fprintf(&out, "$%d", n)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}

// OwnsPort reports whether the port is part of this user's publish block on
// this host. A user's block is immutable for the life of the sandbox, so this
// is a membership test rather than a lookup of what a port currently serves.
func (s *Store) OwnsPort(ctx context.Context, userID string, port int) (bool, error) {
	if userID == "" || port < 1 || port > 65535 {
		return false, nil
	}
	var found int
	err := s.DB.QueryRowContext(ctx, s.query(
		`SELECT 1 FROM sandbox_port_pool WHERE host_id=? AND user_id=? AND host_port=?`),
		s.HostID, userID, port).Scan(&found)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}
