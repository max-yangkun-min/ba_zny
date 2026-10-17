package sessionconsole

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	_ "modernc.org/sqlite"
)

type store struct {
	lock            *sql.DB
	db              *sql.DB
	started         time.Time
	nextMaintenance time.Time
	pending         map[string]bool
	node, workspace string
}

func openStore(workspace, node string) (*store, error) {
	lock, e := sql.Open("sqlite", filepath.Join(workspace, ".session-console-"+hash(node)+".lock.db"))
	if e != nil {
		return nil, e
	}
	lock.SetMaxOpenConns(1)
	if _, e = lock.Exec(`BEGIN EXCLUSIVE`); e != nil {
		lock.Close()
		return nil, e
	}
	success := false
	defer func() {
		if !success {
			lock.Close()
		}
	}()
	params := url.Values{"_pragma": {"busy_timeout=1000", "journal_mode=WAL", "synchronous=NORMAL"}}
	db, e := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: filepath.Join(workspace, ".session-console-"+hash(node)+".db"), RawQuery: params.Encode()}).String())
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS cursors (session TEXT PRIMARY KEY,offset INTEGER NOT NULL,tail TEXT NOT NULL,skipping INTEGER NOT NULL DEFAULT 0)`,
		`CREATE TABLE IF NOT EXISTS selections (session TEXT PRIMARY KEY,model TEXT NOT NULL,reasoning TEXT NOT NULL,at TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS pending_turns (session TEXT PRIMARY KEY,run TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS gaps (session TEXT PRIMARY KEY)`,
		`CREATE TABLE IF NOT EXISTS facts (session TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(session,kind,id))`,
		`CREATE INDEX IF NOT EXISTS facts_at ON facts(at)`,
		`CREATE TABLE IF NOT EXISTS daily_archive (day TEXT NOT NULL,kind TEXT NOT NULL,total INTEGER NOT NULL,PRIMARY KEY(day,kind))`,
		`CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY,session TEXT NOT NULL,at TEXT NOT NULL,tokens INTEGER,failed INTEGER NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS calls_at ON calls(at)`,
	} {
		if _, e = db.Exec(q); e != nil {
			db.Close()
			return nil, e
		}
	}
	var hasDecodeColumn int
	if e = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('calls') WHERE name='stream_duration_ms'`).Scan(&hasDecodeColumn); e != nil {
		db.Close()
		return nil, e
	}
	if hasDecodeColumn == 0 {
		if _, e = db.Exec(`ALTER TABLE calls ADD COLUMN stream_duration_ms REAL`); e != nil {
			db.Close()
			return nil, e
		}
	}
	if _, e = db.Exec(`INSERT OR IGNORE INTO settings VALUES('started',?)`, time.Now().UTC().Format(timeFormat)); e != nil {
		db.Close()
		return nil, e
	}
	var start string
	if e = db.QueryRow(`SELECT value FROM settings WHERE key='started'`).Scan(&start); e != nil {
		db.Close()
		return nil, e
	}
	if _, e = db.Exec(`BEGIN;
DELETE FROM cursors WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key='lifetime_v1');
DELETE FROM gaps WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key='lifetime_v1');
DELETE FROM pending_turns WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key='lifetime_v1');
INSERT OR IGNORE INTO settings VALUES('lifetime_v1','1');
COMMIT;`); e != nil {
		db.Close()
		return nil, e
	}
	success = true
	return &store{lock: lock, db: db, pending: map[string]bool{}, started: parseTime(start), node: node, workspace: workspace}, nil
}
func hash(s string) string { sum := sha256.Sum256([]byte(s)); return hex.EncodeToString(sum[:16]) }
func fileIdentity(target, cwd string) (string, bool) {
	if target == "" || strings.ContainsRune(target, 0) {
		return "", false
	}
	if !path.IsAbs(target) {
		if !path.IsAbs(cwd) {
			return "", false
		}
		target = path.Join(cwd, target)
	}
	return hash(path.Clean(target)), true
}

type record struct {
	Kind string `json:"kind"`
	At   string `json:"timestamp"`
	Data struct {
		At        string                          `json:"timestamp"`
		Model     string                          `json:"model"`
		Reasoning string                          `json:"reasoning_level"`
		Node      string                          `json:"node_id"`
		Run       string                          `json:"run_id"`
		Scope     string                          `json:"scope"`
		Status    string                          `json:"status"`
		Reason    string                          `json:"start_reason"`
		Cwd       string                          `json:"console_cwd"`
		Artifacts []struct{ Kind, Target string } `json:"final_artifacts"`
	} `json:"data"`
}

// Runner entries put compact data and kind before potentially large output.
// Read only the bounded first fragment; never buffer an entire final answer.
func runEndPrefix(prefix []byte) (record, bool) {
	var r record
	d := json.NewDecoder(bytes.NewReader(prefix))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return r, false
	}
	for d.More() {
		key, err := d.Token()
		if err != nil {
			return r, false
		}
		switch key {
		case "data":
			err = d.Decode(&r.Data)
		case "kind":
			err = d.Decode(&r.Kind)
		default:
			var ignored json.RawMessage
			err = d.Decode(&ignored)
		}
		if err != nil {
			return r, false
		}
		if r.Kind == "run_end" && r.Data.At != "" && r.Data.Run != "" {
			r.At = r.Data.At
			return r, true
		}
	}
	return r, false
}

func tailHash(f *os.File, offset int64) string {
	start := offset - 64
	if start < 0 {
		start = 0
	}
	b := make([]byte, offset-start)
	_, _ = f.ReadAt(b, start)
	return hash(string(b))
}

func (s *store) consume(ctx context.Context, item Session, budget int64) (used int64, incomplete bool, err error) {
	s.pending[item.ID] = true
	if filepath.Base(item.ID) != item.ID || strings.ContainsAny(item.ID, `/\`) {
		return 0, true, errors.New("invalid session id")
	}
	f, e := sessions.OpenRegularNoFollow(s.workspace, filepath.Join(item.ID, ".blade", "history", "session.jsonl"))
	if e != nil {
		if errors.Is(e, os.ErrNotExist) {
			s.pending[item.ID] = false
			return 0, true, nil
		}
		return 0, true, e
	}
	defer f.Close()
	info, e := f.Stat()
	if e != nil {
		return 0, true, e
	}
	var offset int64
	var last string
	var skipping bool
	e = s.db.QueryRowContext(ctx, `SELECT offset,tail,skipping FROM cursors WHERE session=?`, item.ID).Scan(&offset, &last, &skipping)
	if e != nil && !errors.Is(e, sql.ErrNoRows) {
		return 0, true, e
	}
	cursorExists := e == nil
	if offset > info.Size() || (last != "" && tailHash(f, offset) != last) {
		offset = 0
		skipping = false
	}
	if cursorExists && offset == info.Size() && !skipping {
		s.pending[item.ID] = false
		var gaps int
		e = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM gaps WHERE session=?`, item.ID).Scan(&gaps)
		return 0, gaps > 0, e
	}
	if _, e = f.Seek(offset, io.SeekStart); e != nil {
		return 0, true, e
	}
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return 0, true, e
	}
	defer tx.Rollback()
	reader := bufio.NewReaderSize(io.LimitReader(f, budget), 64<<10)
	for used < budget {
		line, e := reader.ReadSlice('\n')
		size := int64(len(line))
		summaryPrefix := false
		annotation := bytes.Contains(line, []byte(`"console_selection"`)) || bytes.Contains(line, []byte(`"run_timing"`)) || bytes.Contains(line, []byte(`"run_end"`)) || bytes.Contains(line, []byte(`"post_chat_followup"`))
		if errors.Is(e, bufio.ErrBufferFull) {
			if !skipping && annotation {
				if projected, ok := runEndPrefix(line); ok {
					line, _ = json.Marshal(projected)
					e, summaryPrefix = nil, true
				} else {
					incomplete = true
				}
			}
			skipping = true
			if !summaryPrefix {
				used += size
				offset += size
				continue
			}
		}
		if e != nil {
			if skipping {
				used += int64(len(line))
				offset += int64(len(line))
			}
			break
		}
		used += size
		offset += size
		if skipping && !summaryPrefix {
			skipping = false
			continue
		}
		if !annotation {
			continue
		}
		var r record
		if json.Unmarshal(line, &r) != nil {
			incomplete = true
			continue
		}
		at := parseTime(r.At)
		if r.Data.Node != "" && r.Data.Node != s.node {
			continue
		}
		ids := []string{}
		kind := ""
		switch r.Kind {
		case "console_selection":
			_, e = tx.ExecContext(ctx, `INSERT INTO selections VALUES(?,?,?,?) ON CONFLICT(session) DO UPDATE SET model=excluded.model,reasoning=excluded.reasoning,at=excluded.at WHERE excluded.at>=selections.at`, item.ID, r.Data.Model, r.Data.Reasoning, at.UTC().Format(timeFormat))
			if e != nil {
				return used, true, e
			}
			continue
		case "run_timing", "run_end":
			if r.Data.Scope != "chat" {
				continue
			}
			origin := ""
			switch r.Data.Reason {
			case "":
				if r.Data.Status == "completed" && r.Data.Run != "" {
					if _, e = tx.ExecContext(ctx, `INSERT OR IGNORE INTO facts VALUES(?,?,?,?)`, item.ID, "estimated_turn", r.Data.Run, at.UTC().Format(timeFormat)); e != nil {
						return used, true, e
					}
				}
				continue
			case "user":
				origin = r.Data.Run
			case "ask-user-resume", "parent-continuation":
				e = tx.QueryRowContext(ctx, `SELECT run FROM pending_turns WHERE session=?`, item.ID).Scan(&origin)
				if e != nil && !errors.Is(e, sql.ErrNoRows) {
					return used, true, e
				}
			default:
				continue
			}
			if r.Data.Status == "paused" && origin != "" {
				_, e = tx.ExecContext(ctx, `INSERT INTO pending_turns VALUES(?,?) ON CONFLICT(session) DO UPDATE SET run=excluded.run`, item.ID, origin)
			} else {
				_, e = tx.ExecContext(ctx, `DELETE FROM pending_turns WHERE session=?`, item.ID)
				if r.Data.Status == "completed" && origin != "" {
					kind = "turn"
					ids = append(ids, origin)
				}
			}
			if e != nil {
				return used, true, e
			}
		case "post_chat_followup":
			kind = "file"
			for _, a := range r.Data.Artifacts {
				if a.Kind != "file" {
					continue
				}
				id, ok := fileIdentity(a.Target, r.Data.Cwd)
				if !ok {
					incomplete = true
					continue
				}
				ids = append(ids, id)
			}
		}
		for _, id := range ids {
			if _, e = tx.ExecContext(ctx, `INSERT OR IGNORE INTO facts VALUES(?,?,?,?)`, item.ID, kind, id, at.UTC().Format(timeFormat)); e != nil {
				return used, true, e
			}
		}
	}
	if _, e = tx.ExecContext(ctx, `INSERT INTO cursors VALUES(?,?,?,?) ON CONFLICT(session) DO UPDATE SET offset=excluded.offset,tail=excluded.tail,skipping=excluded.skipping`, item.ID, offset, tailHash(f, offset), skipping); e != nil {
		return used, true, e
	}
	if incomplete {
		if _, e = tx.ExecContext(ctx, `INSERT OR IGNORE INTO gaps VALUES(?)`, item.ID); e != nil {
			return used, true, e
		}
	}
	var gaps int
	if e = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM gaps WHERE session=?`, item.ID).Scan(&gaps); e != nil {
		return used, true, e
	}
	incomplete = incomplete || gaps > 0
	if e = tx.Commit(); e != nil {
		return used, true, e
	}
	s.pending[item.ID] = offset < info.Size()
	return used, incomplete || s.pending[item.ID], nil
}
func (s *store) counts(ctx context.Context, now time.Time) (map[string]Counts, error) {
	out := map[string]Counts{}
	rows, e := s.db.QueryContext(ctx, `SELECT session,kind,COUNT(*) FROM facts GROUP BY session,kind`)
	if e != nil {
		return nil, e
	}
	for rows.Next() {
		var id, kind string
		var n int64
		if e = rows.Scan(&id, &kind, &n); e != nil {
			rows.Close()
			return nil, e
		}
		v := out[id]
		if kind == "estimated_turn" {
			v.Estimated = n
			v.Turns += n
		} else if kind == "turn" {
			v.Turns += n
		} else {
			v.Files = n
		}
		out[id] = v
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, e
	}
	rows, e = s.db.QueryContext(ctx, `SELECT session,COUNT(*),COUNT(tokens),COALESCE(SUM(tokens),0),SUM(failed),
COALESCE(SUM(CASE WHEN failed=0 AND tokens>=0 AND stream_duration_ms>0 THEN tokens END),0),
COALESCE(SUM(CASE WHEN failed=0 AND tokens>=0 AND stream_duration_ms>0 THEN stream_duration_ms END),0),
COUNT(CASE WHEN failed=0 AND tokens>=0 AND stream_duration_ms>0 THEN 1 END)
FROM calls WHERE at>=? GROUP BY session`, now.Add(-time.Minute).UTC().Format(timeFormat))
	if e != nil {
		return nil, e
	}
	for rows.Next() {
		var id string
		var c Counts
		if e = rows.Scan(&id, &c.Calls, &c.Known, &c.Tokens, &c.Errors, &c.DecodeTokens, &c.DecodeMS, &c.DecodeSamples); e != nil {
			rows.Close()
			return nil, e
		}
		old := out[id]
		c.Turns = old.Turns
		c.Estimated = old.Estimated
		c.Files = old.Files
		c.setDecodeRate()
		out[id] = c
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return nil, e
	}
	rows, e = s.db.QueryContext(ctx, `SELECT kind,total FROM daily_archive`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	anonymous := Counts{}
	for rows.Next() {
		var kind string
		var count int64
		if e = rows.Scan(&kind, &count); e != nil {
			return nil, e
		}
		if kind == "estimated_turn" {
			anonymous.Estimated += count
			anonymous.Turns += count
		} else if kind == "turn" {
			anonymous.Turns += count
		} else {
			anonymous.Files += count
		}
	}
	out[""] = anonymous
	return out, rows.Err()
}

func (s *store) close() {
	s.db.Close()
	if s.lock != nil {
		s.lock.Close()
	}
}

func (s *store) maintain(ctx context.Context, items []Session, now time.Time) error {
	if now.Before(s.nextMaintenance) {
		return nil
	}
	present := map[string]bool{}
	for _, it := range items {
		present[it.ID] = true
	}
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	rows, e := tx.QueryContext(ctx, `SELECT session FROM cursors`)
	if e != nil {
		return e
	}
	removed := []string{}
	for rows.Next() {
		var id string
		if e = rows.Scan(&id); e != nil {
			rows.Close()
			return e
		}
		if !present[id] {
			removed = append(removed, id)
		}
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return e
	}
	for _, id := range removed {
		rows, e = tx.QueryContext(ctx, `SELECT kind,at FROM facts WHERE session=?`, id)
		if e != nil {
			return e
		}
		totals := map[[2]string]int64{}
		for rows.Next() {
			var kind, at string
			if e = rows.Scan(&kind, &at); e != nil {
				rows.Close()
				return e
			}
			totals[[2]string{Day(parseTime(at)), kind}]++
		}
		e = rows.Err()
		rows.Close()
		if e != nil {
			return e
		}
		for key, n := range totals {
			if _, e = tx.ExecContext(ctx, `INSERT INTO daily_archive VALUES(?,?,?) ON CONFLICT(day,kind) DO UPDATE SET total=total+excluded.total`, key[0], key[1], n); e != nil {
				return e
			}
		}
		for _, table := range []string{"facts", "cursors", "gaps", "pending_turns", "selections"} {
			if _, e = tx.ExecContext(ctx, `DELETE FROM `+table+` WHERE session=?`, id); e != nil {
				return e
			}
		}
	}
	if e = tx.Commit(); e != nil {
		return e
	}
	s.nextMaintenance = now.Add(10 * time.Minute)
	return nil
}

func (s *store) selections(ctx context.Context, items []Session) error {
	rows, err := s.db.QueryContext(ctx, `SELECT session,model,reasoning FROM selections`)
	if err != nil {
		return err
	}
	defer rows.Close()
	byID := map[string]int{}
	for i := range items {
		byID[items[i].ID] = i
	}
	for rows.Next() {
		var id, model, reasoning string
		if err := rows.Scan(&id, &model, &reasoning); err != nil {
			return err
		}
		if i, ok := byID[id]; ok {
			if model != "" {
				items[i].Model = model
			}
			items[i].Reasoning = reasoning
		}
	}
	return rows.Err()
}
