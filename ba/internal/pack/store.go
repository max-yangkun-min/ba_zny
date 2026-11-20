package pack

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

var ErrNotFound = errors.New("百变包不存在")
var ErrConflict = errors.New("该名称和版本已经存在，请使用新版本")

type cached struct {
	key     string
	profile Profile
}
type Store struct {
	DB       *sql.DB
	Postgres bool
	Original Manifest
	Styles   map[string]Package
	mu       sync.Mutex
	cache    map[string]cached
}

func New(db *sql.DB, postgres bool, root string) (*Store, error) {
	raw, e := os.ReadFile(filepath.Join(root, "builtin/packs/original/pack.json"))
	if e != nil {
		return nil, e
	}
	m, e := Parse(raw, nil, true)
	if e != nil {
		return nil, e
	}
	s := &Store{DB: db, Postgres: postgres, Original: m, Styles: map[string]Package{}, cache: map[string]cached{}}
	entries, e := os.ReadDir(filepath.Join(root, "builtin/packs/styles"))
	if e != nil {
		return nil, e
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		raw, files, err := ImportDirectory(filepath.Join(root, "builtin/packs/styles", entry.Name()))
		if err != nil {
			return nil, err
		}
		manifest, err := Parse(raw, files, true)
		if err != nil {
			return nil, err
		}
		if manifest.Kind != "style" || manifest.Name != entry.Name() || len(manifest.Regions) != 0 {
			return nil, fmt.Errorf("内置风格目录与清单不一致: %s", entry.Name())
		}
		s.Styles[manifest.Name] = Package{Manifest: manifest, Files: files, Source: "builtin", Enabled: true}
	}
	for _, name := range []string{"clean", "full"} {
		if _, ok := s.Styles[name]; !ok {
			return nil, fmt.Errorf("缺少内置风格: %s", name)
		}
	}
	return s, nil
}
func (s *Store) bind(n int) string {
	if s.Postgres {
		return fmt.Sprintf("$%d", n)
	}
	return "?"
}
func (s *Store) List(ctx context.Context, user string) ([]Package, error) {
	return s.list(ctx, s.DB, user)
}
func (s *Store) list(ctx context.Context, q queryer, user string) ([]Package, error) {
	rows, e := q.QueryContext(ctx, `SELECT v.manifest,v.files,i.source,i.enabled,v.digest FROM pack_install i JOIN pack_version v ON i.name=v.name AND i.version=v.version WHERE i.user_id=`+s.bind(1)+` ORDER BY i.source,i.name`, user)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Package{}
	for rows.Next() {
		var raw, files string
		var p Package
		if e = rows.Scan(&raw, &files, &p.Source, &p.Enabled, &p.Digest); e != nil {
			return nil, e
		}
		if e = json.Unmarshal([]byte(files), &p.Files); e != nil {
			return nil, e
		}
		p.Manifest, e = Parse([]byte(raw), p.Files, false)
		if e != nil {
			return nil, e
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// Read installs on every request to invalidate across gateway replicas. Cached
// composition is keyed by their immutable digests, not process-local mutations.
func (s *Store) Profile(ctx context.Context, user string) (Profile, error) {
	return s.profile(ctx, s.DB, user)
}
func (s *Store) profile(ctx context.Context, q queryer, user string) (Profile, error) {
	ps, e := s.composition(ctx, q, user)
	if e != nil {
		return Profile{}, e
	}
	base, e := s.base(ctx, q)
	if e != nil {
		return Profile{}, e
	}
	warnings := make([][]string, len(ps))
	for i, p := range ps {
		warnings[i] = p.Manifest.Warnings
	}
	keyRaw, _ := json.Marshal(struct {
		Base     Manifest
		Packages []Package
		Warnings [][]string
	}{base, ps, warnings})
	sum := sha256.Sum256(keyRaw)
	key := hex.EncodeToString(sum[:])
	s.mu.Lock()
	defer s.mu.Unlock()
	if c, ok := s.cache[user]; ok && c.key == key {
		return c.profile, nil
	}
	p := Resolve(base, ps)
	if len(s.cache) >= 1024 {
		clear(s.cache)
	}
	s.cache[user] = cached{key, p}
	return p, nil
}
func (s *Store) Save(ctx context.Context, user, source string, raw []byte, files map[string]string) (Profile, error) {
	if source != "user" && source != "fixture" {
		return Profile{}, fmt.Errorf("无效的包来源")
	}
	m, e := Parse(raw, files, false)
	if e != nil {
		return Profile{}, e
	}
	if files == nil {
		files = map[string]string{}
	}
	fb, _ := json.Marshal(files)
	var canonical any
	_ = json.Unmarshal(raw, &canonical)
	mb, _ := json.Marshal(canonical)
	sum := sha256.Sum256(append(append(mb, '\n'), fb...))
	digest := hex.EncodeToString(sum[:])
	now := time.Now().UTC().Format(time.RFC3339Nano)
	e = s.write(ctx, user, func(q queryer) error {
		if source == "user" && len(m.Layout) > 0 {
			packages, err := s.composition(ctx, q, user)
			if err != nil {
				return err
			}
			base, err := s.base(ctx, q)
			if err != nil {
				return err
			}
			if err = validateUserLayout(base, packages, m); err != nil {
				return err
			}
		}
		return s.save(ctx, q, user, source, m, mb, fb, digest, now)
	})
	if e != nil {
		return Profile{}, e
	}
	return s.Profile(ctx, user)
}
func (s *Store) save(ctx context.Context, q queryer, user, source string, m Manifest, mb, fb []byte, digest, now string) error {
	if len(m.Components) > 0 {
		base, e := s.base(ctx, q)
		if e != nil {
			return e
		}
		for _, component := range m.Components {
			for _, original := range base.Components {
				if component.ID == original.ID {
					return fmt.Errorf("包组件不能与原版组件重名: %s", component.ID)
				}
			}
			// A user package that redeclares a style page would otherwise be allowed
			// to place that style's page as if it owned it.
			for _, style := range s.Styles {
				if source == "user" && slices.ContainsFunc(style.Manifest.Components, func(c Component) bool { return c.ID == component.ID }) {
					return fmt.Errorf("包组件不能与内置风格组件重名: %s", component.ID)
				}
			}
		}
	}
	_, e := q.ExecContext(ctx, `INSERT INTO pack_version(name,version,manifest,files,digest,author_user_id,created_at) VALUES (`+s.bind(1)+`,`+s.bind(2)+`,`+s.bind(3)+`,`+s.bind(4)+`,`+s.bind(5)+`,`+s.bind(6)+`,`+s.bind(7)+`) ON CONFLICT(name,version) DO NOTHING`, m.Name, m.Version, string(mb), string(fb), digest, user, now)
	if e != nil {
		return e
	}
	var existing string
	e = q.QueryRowContext(ctx, `SELECT digest FROM pack_version WHERE name=`+s.bind(1)+` AND version=`+s.bind(2), m.Name, m.Version).Scan(&existing)
	if e != nil {
		return e
	}
	if existing != digest {
		return ErrConflict
	}
	_, e = q.ExecContext(ctx, `INSERT INTO pack_install(user_id,name,version,enabled,source,updated_at) VALUES (`+s.bind(1)+`,`+s.bind(2)+`,`+s.bind(3)+`,`+s.bind(4)+`,`+s.bind(5)+`,`+s.bind(6)+`) ON CONFLICT(user_id,name) DO UPDATE SET version=excluded.version,enabled=excluded.enabled,source=excluded.source,updated_at=excluded.updated_at`, user, m.Name, m.Version, true, source, now)
	return e
}
func (s *Store) Enable(ctx context.Context, user, name string, enabled bool) (Profile, error) {
	e := s.write(ctx, user, func(q queryer) error {
		r, e := q.ExecContext(ctx, `UPDATE pack_install SET enabled=`+s.bind(1)+`,updated_at=`+s.bind(2)+` WHERE user_id=`+s.bind(3)+` AND name=`+s.bind(4), enabled, time.Now().UTC().Format(time.RFC3339Nano), user, name)
		if e != nil {
			return e
		}
		n, _ := r.RowsAffected()
		if n == 0 {
			return ErrNotFound
		}
		return nil
	})
	if e != nil {
		return Profile{}, e
	}
	return s.Profile(ctx, user)
}

// Reset is the escape route back to a clean account interface.
func (s *Store) Reset(ctx context.Context, user string) (Profile, error) {
	return s.selectStyle(ctx, user, "clean", true)
}

func (s *Store) File(ctx context.Context, user, name, p string) (string, error) {
	if !FilePath(p) {
		return "", ErrNotFound
	}
	ps, e := s.composition(ctx, s.DB, user)
	if e != nil {
		return "", e
	}
	for _, pkg := range ps {
		if pkg.Enabled && pkg.Manifest.Name == name {
			if v, ok := pkg.Files[p]; ok {
				return v, nil
			}
		}
	}
	return "", ErrNotFound
}

// ImportDirectory is restricted to the administrator-only development endpoint.
func ImportDirectory(dir string) ([]byte, map[string]string, error) {
	root, e := os.OpenRoot(dir)
	if e != nil {
		return nil, nil, e
	}
	defer root.Close()
	files := map[string]string{}
	size := 0
	e = fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("包文件必须是普通文件: %s", p)
		}
		info, e := d.Info()
		if e != nil {
			return e
		}
		size += int(info.Size())
		if size > MaxPackageBytes {
			return fmt.Errorf("百变包超过 2 MiB")
		}
		raw, e := root.ReadFile(p)
		if e != nil {
			return e
		}
		files[p] = string(raw)
		return nil
	})
	raw := []byte(files["pack.json"])
	delete(files, "pack.json")
	return raw, files, e
}
