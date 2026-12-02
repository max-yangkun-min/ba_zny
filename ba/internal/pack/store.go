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
	"strings"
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
	DB          *sql.DB
	Postgres    bool
	Original    Manifest
	Styles      map[string]Package
	Miniapps    map[string]Package
	sessionApps map[[2]string]string
	mu          sync.Mutex
	cache       map[string]cached
}

func New(db *sql.DB, postgres bool, root string) (*Store, error) {
	raw, e := os.ReadFile(filepath.Join(root, "builtin/packs/original/pack.json"))
	if e != nil {
		return nil, e
	}
	m, e := Parse(raw, nil, TrustBuiltin)
	if e != nil {
		return nil, e
	}
	s := &Store{DB: db, Postgres: postgres, Original: m, Styles: map[string]Package{}, cache: map[string]cached{}}
	s.Miniapps = map[string]Package{}
	for _, group := range []struct {
		dir, kind, source string
		target            map[string]Package
	}{{"styles", "style", "builtin", s.Styles}, {"miniapps", "miniapp", "miniapp", s.Miniapps}} {
		dir := filepath.Join(root, "builtin/packs", group.dir)
		entries, err := os.ReadDir(dir)
		if errors.Is(err, os.ErrNotExist) && group.kind == "miniapp" {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			raw, files, err := ImportDirectory(filepath.Join(dir, entry.Name()))
			if err != nil {
				return nil, err
			}
			m, err := Parse(raw, files, TrustBuiltin)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", entry.Name(), err)
			}
			if m.Kind != group.kind || m.Name != entry.Name() || len(m.Regions) != 0 || s.Styles[m.Name].Enabled {
				return nil, fmt.Errorf("内置包目录与清单不一致: %s", entry.Name())
			}
			group.target[m.Name] = Package{Manifest: m, Files: files, Source: group.source, Enabled: true, Digest: packageDigest(raw, mustJSON(files))}
		}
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
	catalog, err := s.loadStyleCatalog(ctx, s.DB)
	if err != nil {
		return nil, err
	}
	current, _, err := s.currentStyle(ctx, s.DB, user, catalog)
	if err != nil {
		return nil, err
	}
	out := []Package{}
	visible, err := s.compositionMetadata(ctx, s.DB, user)
	if err != nil {
		return nil, err
	}
	for _, p := range visible {
		if p.Source == "miniapp" && p.Enabled {
			p.Files = map[string]string{}
			out = append(out, p)
		}
	}
	for name, p := range catalog.styles {
		if catalog.selectable(name) && (!catalog.locked() || name == current) {
			p.Files = map[string]string{}
			out = append(out, p)
		}
	}
	slices.SortFunc(out, func(a, b Package) int { return strings.Compare(a.Manifest.Name, b.Manifest.Name) })
	return out, nil
}

const installJoin = ` FROM pack_install i JOIN pack_version v ON i.name=v.name AND i.version=v.version WHERE `
const installMetadataQuery = `SELECT v.manifest,i.source,i.enabled,v.digest,i.name,i.version` + installJoin
const installQuery = `SELECT v.manifest,v.files,i.source,i.enabled,v.digest,i.name,i.version` + installJoin

func (s *Store) list(ctx context.Context, q queryer, user string, withFiles bool) ([]Package, error) {
	where := "i.user_id=" + s.bind(1)
	args := []any{user}
	query := installQuery
	if !withFiles {
		query = installMetadataQuery
		if user != PlatformUser {
			where = "i.user_id IN (" + s.bind(1) + "," + s.bind(2) + ") AND (i.source <> 'user' OR i.name='my-layout' OR i.name LIKE 'my-layout.%')"
			args = append(args, PlatformUser)
		}
	}
	rows, e := q.QueryContext(ctx, query+where+` ORDER BY i.source,i.name`, args...)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Package{}
	for rows.Next() {
		p, _, err := readInstall(rows, withFiles)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type scanner interface{ Scan(...any) error }

func readInstall(row scanner, withFiles bool) (Package, json.RawMessage, error) {
	var raw, files, name, version string
	var p Package
	cols := []any{&raw}
	if withFiles {
		cols = append(cols, &files)
	}
	cols = append(cols, &p.Source, &p.Enabled, &p.Digest, &name, &version)
	if err := row.Scan(cols...); err != nil {
		return p, nil, err
	}
	if withFiles {
		if err := json.Unmarshal([]byte(files), &p.Files); err != nil {
			return p, nil, err
		}
	}
	m, err := ReadStoredManifest([]byte(raw))
	m.Name, m.Version = name, version
	p.Manifest = m
	if !withFiles {
		p.storedName = name
	}
	return p, json.RawMessage(raw), err
}

// Load only selected immutable versions. An installation can switch while its
// old version is being read, so the second query must not consult pack_install.
func (s *Store) loadFiles(ctx context.Context, q queryer, packages []Package) error {
	type ref struct{ name, version string }
	selected := make(map[ref]*Package)
	for i := range packages {
		p := &packages[i]
		// Unit settings have no files, and their old versions may be pruned.
		if p.Source != "unit" && p.Enabled && p.storedName != "" && p.Files == nil {
			selected[ref{p.storedName, p.Manifest.Version}] = p
		}
	}
	if len(selected) == 0 {
		return nil
	}
	// Bound the SQL bind count even on SQLite.
	for len(selected) > 0 {
		keys := make(map[ref]*Package)
		var args []any
		var tuples []string
		for key, p := range selected {
			tuples = append(tuples, "("+s.bind(len(args)+1)+","+s.bind(len(args)+2)+")")
			args = append(args, key.name, key.version)
			keys[key] = p
			delete(selected, key)
			if len(keys) == 200 {
				break
			}
		}
		rows, err := q.QueryContext(ctx, "SELECT name,version,files FROM pack_version WHERE (name,version) IN (VALUES "+strings.Join(tuples, ",")+")", args...)
		if err != nil {
			return err
		}
		for rows.Next() {
			var key ref
			var raw []byte
			if err = rows.Scan(&key.name, &key.version, &raw); err != nil {
				break
			}
			if err = json.Unmarshal(raw, &keys[key].Files); err != nil {
				break
			}
			delete(keys, key)
		}
		if err == nil {
			err = rows.Err()
		}
		rows.Close()
		if err != nil {
			return err
		}
		if len(keys) != 0 {
			return ErrNotFound
		}
	}
	return nil
}

func packageFile(p Package, name string) (string, error) {
	content, ok := p.Files[name]
	if !ok {
		return "", ErrNotFound
	}
	return content, nil
}

func mustJSON(value any) []byte {
	raw, _ := json.Marshal(value)
	return raw
}

func packageDigest(manifest, files []byte) string {
	hash := sha256.New()
	hash.Write(manifest)
	hash.Write([]byte{'\n'})
	hash.Write(files)
	return hex.EncodeToString(hash.Sum(nil))
}

// Read installs on every request to invalidate across gateway replicas. Cached
// composition is keyed by their immutable digests, not process-local mutations.
func (s *Store) Profile(ctx context.Context, user string) (Profile, error) {
	return s.profile(ctx, s.DB, user)
}
func (s *Store) profile(ctx context.Context, q queryer, user string) (Profile, error) {
	ps, e := s.compositionMetadata(ctx, q, user)
	if e != nil {
		return Profile{}, e
	}
	base := s.base()
	type packageKey struct {
		Source, Name, Version, Digest string
		Enabled                       bool
		Warnings                      []string
	}
	keys := make([]packageKey, 0, len(ps))
	for _, p := range ps {
		digest := p.Digest
		if digest == "" {
			digest = packageDigest(mustJSON(p.Manifest), mustJSON(p.Files))
		}
		keys = append(keys, packageKey{p.Source, p.Manifest.Name, p.Manifest.Version, digest, p.Enabled, p.Manifest.Warnings})
	}
	keyRaw := mustJSON(struct {
		Base     Manifest
		Packages []packageKey
	}{base, keys})
	sum := sha256.Sum256(keyRaw)
	key := hex.EncodeToString(sum[:])
	s.mu.Lock()
	c, ok := s.cache[user]
	s.mu.Unlock()
	if ok && c.key == key {
		return c.profile, nil
	}
	if e = s.loadFiles(ctx, q, ps); e != nil {
		return Profile{}, e
	}
	p := Resolve(base, ps)
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.cache) >= 1024 {
		clear(s.cache)
	}
	s.cache[user] = cached{key, p}
	return p, nil
}

// SaveFixture installs a test fixture without exposing a member upload endpoint.
func (s *Store) SaveFixture(ctx context.Context, user string, raw []byte, files map[string]string) (Profile, error) {
	if user == PlatformUser {
		return Profile{}, fmt.Errorf("无效的测试包账号")
	}
	m, err := Parse(raw, files, TrustBuiltin)
	if err != nil {
		return Profile{}, err
	}
	if m.Kind != "" || m.Name == "original" || strings.HasPrefix(m.Name, "my-layout") {
		return Profile{}, fmt.Errorf("无效的测试包")
	}
	if files == nil {
		files = map[string]string{}
	}
	mb, fb := raw, mustJSON(files)
	err = s.write(ctx, user, func(q queryer) error {
		return s.save(ctx, q, user, "fixture", m, mb, fb, packageDigest(mb, fb), platformTime())
	})
	if err != nil {
		return Profile{}, err
	}
	return s.Profile(ctx, user)
}
func (s *Store) save(ctx context.Context, q queryer, user, source string, m Manifest, mb, fb []byte, digest, now string) error {

	if len(m.Components) > 0 {
		base := s.base()
		for _, component := range m.Components {
			for _, original := range base.Components {
				if component.ID == original.ID {
					return fmt.Errorf("包组件不能与原版组件重名: %s", component.ID)
				}
			}
			// A user package that redeclares a style page would otherwise be allowed
			// to place that style's page as if it owned it.
			for _, style := range s.Styles {
				if source != "unit" && slices.ContainsFunc(style.Manifest.Components, func(c Component) bool { return c.ID == component.ID }) {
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
func (s *Store) EnableFixture(ctx context.Context, user, name string, enabled bool) (Profile, error) {
	e := s.write(ctx, user, func(q queryer) error {
		r, e := q.ExecContext(ctx, `UPDATE pack_install SET enabled=`+s.bind(1)+`,updated_at=`+s.bind(2)+` WHERE user_id=`+s.bind(3)+` AND name=`+s.bind(4)+` AND source='fixture'`, enabled, time.Now().UTC().Format(time.RFC3339Nano), user, name)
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

func (s *Store) File(ctx context.Context, user, name, p string) (string, error) {
	if !FilePath(p) {
		return "", ErrNotFound
	}
	ps, e := s.compositionMetadata(ctx, s.DB, user)
	if e != nil {
		return "", e
	}
	for i := range ps {
		if ps[i].Enabled && ps[i].Manifest.Name == name {
			if err := s.loadFiles(ctx, s.DB, ps[i:i+1]); err != nil {
				return "", err
			}
			value, err := packageFile(ps[i], p)
			if !errors.Is(err, ErrNotFound) {
				return value, err
			}
		}
	}
	return "", ErrNotFound
}

// ImportDirectory reads a built-in or test package directory.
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
