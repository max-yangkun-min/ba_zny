// Package packrecords owns the data shared by a pack's pages and agent tools.
package packrecords

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packevents"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
	"github.com/google/uuid"
)

const MaxRecordBytes = 128 << 10

var ErrInvalid = errors.New("包数据无效")
var ErrCollection = errors.New("此百变包未提供该数据表")
var ErrWritePermission = errors.New("这个小程序没有使用该接口的权限（需要 records.write）")

type Store struct{ packstate.Store }
type Record struct {
	ID        string          `json:"id"`
	Data      json.RawMessage `json:"data"`
	Rev       int             `json:"rev"`
	UpdatedAt string          `json:"updated_at"`
}

func Segment(value string) bool {
	return value != "" && len(value) <= 256 && !strings.ContainsAny(value, "/%?#\\\x00") && value != "." && value != ".."
}

func (s Store) collection(ctx context.Context, q packstate.SQL, user, name, collection string) (pack.Package, pack.Collection, error) {
	p, err := s.Package(ctx, q, user, name)
	if err != nil {
		return p, pack.Collection{}, err
	}
	c, err := declaredCollection(p.Manifest, collection)
	return p, c, err
}

func declaredCollection(m pack.Manifest, collection string) (pack.Collection, error) {
	for _, c := range m.Collections {
		if c.Name == collection {
			return c, nil
		}
	}
	return pack.Collection{}, ErrCollection
}

func (s Store) writableCollection(ctx context.Context, q packstate.SQL, user, name, collection string, page bool) (pack.Package, pack.Collection, error) {
	if !page {
		return s.collection(ctx, q, user, name, collection)
	}
	if s.Packs == nil || user == "" {
		return pack.Package{}, pack.Collection{}, packstate.ErrUnavailable
	}
	p, active, err := s.Packs.MiniappActivation(ctx, q, user, name)
	if err != nil {
		return p, pack.Collection{}, err
	}
	if !active {
		return p, pack.Collection{}, packstate.ErrMiniappInactive
	}
	if !slices.Contains(p.Manifest.Permissions, "records.write") {
		return p, pack.Collection{}, ErrWritePermission
	}
	c, err := declaredCollection(p.Manifest, collection)
	return p, c, err
}

func validate(c pack.Collection, raw json.RawMessage) (map[string]json.RawMessage, error) {
	var values map[string]json.RawMessage
	if len(raw) > MaxRecordBytes || json.Unmarshal(raw, &values) != nil || values == nil {
		return nil, fmt.Errorf("%w：请提供不超过128KiB的数据对象", ErrInvalid)
	}
	for field, value := range values {
		kind, ok := c.Fields[field]
		if !ok {
			return nil, fmt.Errorf("%w：未声明字段 %s", ErrInvalid, field)
		}
		var text string
		valid := false
		switch kind {
		case "string":
			valid = json.Unmarshal(value, &text) == nil && string(value) != "null"
		case "date":
			if json.Unmarshal(value, &text) == nil {
				_, err := time.Parse("2006-01-02", text)
				valid = err == nil
			}
		case "datetime":
			if json.Unmarshal(value, &text) == nil {
				_, err := time.Parse(time.RFC3339Nano, text)
				valid = err == nil
			}
		case "boolean":
			var b bool
			valid = json.Unmarshal(value, &b) == nil && string(value) != "null"
		case "number":
			var n any
			d := json.NewDecoder(bytes.NewReader(value))
			d.UseNumber()
			if d.Decode(&n) == nil {
				_, valid = n.(json.Number)
			}
		default:
			return nil, fmt.Errorf("%w：字段 %s 的类型无效", ErrInvalid, field)
		}
		if !valid {
			return nil, fmt.Errorf("%w：字段 %s 应为 %s", ErrInvalid, field, kind)
		}
	}
	return values, nil
}

func canonical(raw json.RawMessage) json.RawMessage {
	// Equivalent JSON string escapes must match the same business value.
	var text string
	if len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &text) == nil {
		out, _ := json.Marshal(text)
		return out
	}
	var out bytes.Buffer
	_ = json.Compact(&out, raw)
	return out.Bytes()
}

func (s Store) Query(ctx context.Context, user, name, collection string, filter json.RawMessage, limit, offset int) ([]Record, error) {
	_, c, err := s.collection(ctx, s.DB, user, name, collection)
	if err != nil {
		return nil, err
	}
	if len(filter) == 0 {
		filter = json.RawMessage(`{}`)
	}
	values, err := validate(c, filter)
	if err != nil {
		return nil, err
	}
	if limit == 0 {
		limit = 100
	}
	if limit < 1 || limit > 200 || offset < 0 {
		return nil, fmt.Errorf("%w：查询范围无效", ErrInvalid)
	}
	rows, err := s.DB.QueryContext(ctx, s.Bind(`SELECT id,data,rev,updated_at FROM pack_record WHERE user_id=? AND pack=? AND collection=? ORDER BY updated_at DESC,id`), user, name, collection)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Record{}
	for rows.Next() {
		var r Record
		var text string
		if err = rows.Scan(&r.ID, &text, &r.Rev, &r.UpdatedAt); err != nil {
			return nil, err
		}
		r.Data = json.RawMessage(text)
		var data map[string]json.RawMessage
		if err = json.Unmarshal(r.Data, &data); err != nil {
			return nil, err
		}
		matches := true
		for field, want := range values {
			if !bytes.Equal(canonical(data[field]), canonical(want)) {
				matches = false
				break
			}
		}
		if !matches {
			continue
		}
		if offset > 0 {
			offset--
			continue
		}
		out = append(out, r)
		if len(out) == limit {
			break
		}
	}
	return out, rows.Err()
}

func (s Store) changeEvent(ctx context.Context, q packstate.SQL, user, name, version, collection, action string, r Record) error {
	payload, _ := json.Marshal(map[string]any{"collection": collection, "id": r.ID, "data": r.Data, "rev": r.Rev, "action": action})
	return (packevents.Store{Store: s.Store}).InsertInternal(ctx, q, user, name, version, "record:"+uuid.NewString(), "record:"+collection, payload)
}

func (s Store) Upsert(ctx context.Context, user, name, collection, id string, data json.RawMessage) (Record, bool, error) {
	return s.upsert(ctx, user, name, collection, id, data, false)
}

func (s Store) PageUpsert(ctx context.Context, user, name, collection, id string, data json.RawMessage) (Record, bool, error) {
	return s.upsert(ctx, user, name, collection, id, data, true)
}

func (s Store) upsert(ctx context.Context, user, name, collection, id string, data json.RawMessage, page bool) (Record, bool, error) {
	if id == "" {
		id = uuid.NewString()
	}
	if !Segment(id) {
		return Record{}, false, fmt.Errorf("%w：记录标识无效", ErrInvalid)
	}
	var r Record
	changed := false
	err := s.Write(ctx, user, name, func(q packstate.SQL) error {
		p, c, err := s.writableCollection(ctx, q, user, name, collection, page)
		if err != nil {
			return err
		}
		fields, err := validate(c, data)
		if err != nil {
			return err
		}
		normalized, _ := json.Marshal(fields)
		var previous string
		err = q.QueryRowContext(ctx, s.Bind(`SELECT data,rev,updated_at FROM pack_record WHERE user_id=? AND pack=? AND collection=? AND id=?`), user, name, collection, id).Scan(&previous, &r.Rev, &r.UpdatedAt)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		r.ID, r.Data = id, normalized
		if previous != "" && bytes.Equal([]byte(previous), normalized) {
			return nil
		}
		r.Rev++
		r.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
		_, err = q.ExecContext(ctx, s.Bind(`INSERT INTO pack_record(user_id,pack,collection,id,data,rev,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,pack,collection,id) DO UPDATE SET data=excluded.data,rev=excluded.rev,updated_at=excluded.updated_at`), user, name, collection, id, string(normalized), r.Rev, r.UpdatedAt)
		if err != nil {
			return err
		}
		if err = s.changeEvent(ctx, q, user, name, p.Manifest.Version, collection, "upsert", r); err != nil {
			return err
		}
		changed = true
		return nil
	})
	return r, changed, err
}

func (s Store) Delete(ctx context.Context, user, name, collection, id string) (bool, error) {
	return s.delete(ctx, user, name, collection, id, false)
}

func (s Store) PageDelete(ctx context.Context, user, name, collection, id string) (bool, error) {
	return s.delete(ctx, user, name, collection, id, true)
}

func (s Store) delete(ctx context.Context, user, name, collection, id string, page bool) (bool, error) {
	if !Segment(id) {
		return false, fmt.Errorf("%w：记录标识无效", ErrInvalid)
	}
	changed := false
	err := s.Write(ctx, user, name, func(q packstate.SQL) error {
		p, _, err := s.writableCollection(ctx, q, user, name, collection, page)
		if err != nil {
			return err
		}
		var r Record
		var raw string
		err = q.QueryRowContext(ctx, s.Bind(`SELECT data,rev FROM pack_record WHERE user_id=? AND pack=? AND collection=? AND id=?`), user, name, collection, id).Scan(&raw, &r.Rev)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		r.ID, r.Data, r.Rev = id, json.RawMessage(raw), r.Rev+1
		_, err = q.ExecContext(ctx, s.Bind(`DELETE FROM pack_record WHERE user_id=? AND pack=? AND collection=? AND id=?`), user, name, collection, id)
		if err != nil {
			return err
		}
		if err = s.changeEvent(ctx, q, user, name, p.Manifest.Version, collection, "delete", r); err != nil {
			return err
		}
		changed = true
		return nil
	})
	return changed, err
}

// ClearSimulated only removes records explicitly marked true. Read and delete
// share the same account lock as agent upserts, preserving formal records.
func (s Store) ClearSimulated(ctx context.Context, user, name, collection string) (int, error) {
	count := 0
	err := s.Write(ctx, user, name, func(q packstate.SQL) error {
		p, c, err := s.collection(ctx, q, user, name, collection)
		if err != nil {
			return err
		}
		if c.Fields["simulated"] != "boolean" {
			return ErrCollection
		}
		rows, err := q.QueryContext(ctx, s.Bind(`SELECT id,data,rev FROM pack_record WHERE user_id=? AND pack=? AND collection=?`), user, name, collection)
		if err != nil {
			return err
		}
		records := []Record{}
		for rows.Next() {
			var r Record
			var raw string
			if err = rows.Scan(&r.ID, &raw, &r.Rev); err != nil {
				rows.Close()
				return err
			}
			var data map[string]json.RawMessage
			if err = json.Unmarshal([]byte(raw), &data); err != nil {
				rows.Close()
				return err
			}
			if string(data["simulated"]) == "true" {
				r.Data = json.RawMessage(raw)
				r.Rev++
				records = append(records, r)
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		for _, r := range records {
			if _, err = q.ExecContext(ctx, s.Bind(`DELETE FROM pack_record WHERE user_id=? AND pack=? AND collection=? AND id=?`), user, name, collection, r.ID); err != nil {
				return err
			}
			if err = s.changeEvent(ctx, q, user, name, p.Manifest.Version, collection, "delete", r); err != nil {
				return err
			}
		}
		count = len(records)
		return nil
	})
	return count, err
}
