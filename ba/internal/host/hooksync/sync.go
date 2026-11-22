package hooksync

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/hubclient"
	"golang.org/x/sync/singleflight"
	"golang.org/x/sys/unix"
)

const Budget = 20 * time.Second
const currentFile = "account-hooks-current.json"

var ErrSessionGone = errors.New("session changed during hook preparation")

type Service struct {
	Workspace  string
	Hub        *hubclient.Client
	downloads  singleflight.Group
	refreshMu  sync.Mutex
	refreshing map[string]time.Time
}

type Session struct {
	ID        string
	Owner     string
	Directory string
	Check     func(context.Context) error
}

type generation struct {
	Binding   string            `json:"binding"`
	Directory string            `json:"directory"`
	Manifest  string            `json:"manifest"`
	Updated   time.Time         `json:"updated_at"`
	Hooks     map[string]string `json:"hooks"`
}

type pack struct {
	name string
	raw  []byte
}

type catalog struct {
	manifest string
	packs    []pack
}

func (s *Service) Configs(ctx context.Context, session Session, token string) ([]json.RawMessage, error) {
	if !hubclient.ValidName(session.ID) {
		return nil, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, Budget)
	defer cancel()
	meta := filepath.Join(s.Workspace, ".resource-meta", session.ID)
	manual, err := readManual(meta, session.Directory)
	if err != nil {
		return nil, err
	}
	if s.Hub == nil || token == "" {
		return sortedConfigs(manual), nil
	}
	account := session.Owner
	if account == "" {
		account = session.ID
	}
	binding := digest([]byte(account + "\x00" + s.Hub.Identity()))
	old, err := readGeneration(meta)
	if err != nil {
		return nil, err
	}
	if old != nil && old.Binding == binding {
		configs, err := discover(session.Directory, old, manual)
		if err != nil {
			// A refresh can replace the pointer and remove the old files while
			// this reader is opening them. Retry only against the new pointer.
			latest, readErr := readGeneration(meta)
			if readErr != nil || latest == nil || latest.Binding != binding || latest.Directory == old.Directory {
				return nil, err
			}
			manual, err = readManual(meta, session.Directory)
			if err != nil {
				return nil, err
			}
			configs, err = discover(session.Directory, latest, manual)
			if err != nil {
				return nil, err
			}
			old = latest
		}
		if time.Since(old.Updated) >= 5*time.Second {
			s.refresh(session, meta, token, account, binding)
		}
		return configs, nil
	}
	current, err := s.update(ctx, session, meta, token, account, binding)
	if err != nil {
		return nil, err
	}
	return discover(session.Directory, current, manual)
}

func (s *Service) refresh(session Session, meta, token, account, binding string) {
	key := session.ID + ":" + binding
	s.refreshMu.Lock()
	if s.refreshing == nil {
		s.refreshing = make(map[string]time.Time)
	}
	now := time.Now()
	for k, until := range s.refreshing {
		if !until.IsZero() && now.After(until) {
			delete(s.refreshing, k)
		}
	}
	_, busy := s.refreshing[key]
	if !busy {
		s.refreshing[key] = time.Time{}
	}
	s.refreshMu.Unlock()
	if busy {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), Budget)
		defer cancel()
		_, err := s.update(ctx, session, meta, token, account, binding)
		s.refreshMu.Lock()
		defer s.refreshMu.Unlock()
		if err != nil {
			slog.Warn("account hook refresh failed", "session_id", session.ID, "error", err.Error())
			s.refreshing[key] = time.Now().Add(30 * time.Second)
			return
		}
		delete(s.refreshing, key)
	}()
}

func (s *Service) update(ctx context.Context, session Session, meta, token, account, binding string) (*generation, error) {
	result := s.downloads.DoChan(binding, func() (any, error) {
		shared, cancel := context.WithTimeout(context.Background(), Budget)
		defer cancel()
		return s.download(shared, token, account, binding)
	})
	var prepared catalog
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case downloaded := <-result:
		if downloaded.Err != nil {
			return nil, downloaded.Err
		}
		prepared = downloaded.Val.(catalog)
	}

	guard, err := lock(ctx, s.Workspace, session.ID)
	if err != nil {
		return nil, err
	}
	defer guard.Close()
	if err := session.Check(ctx); err != nil {
		return nil, err
	}
	old, err := readGeneration(meta)
	if err != nil {
		return nil, err
	}
	current := generation{Binding: binding, Manifest: prepared.manifest, Updated: time.Now().UTC(), Hooks: make(map[string]string)}
	if old != nil && old.Binding == binding && old.Manifest == prepared.manifest {
		current.Directory, current.Hooks = old.Directory, old.Hooks
	} else if len(prepared.packs) != 0 {
		current.Directory, err = stage(ctx, session.Directory, prepared.packs, current.Hooks)
		if err != nil {
			return nil, err
		}
	}
	published := false
	defer func() {
		if !published && current.Directory != "" && (old == nil || old.Directory != current.Directory) {
			if root, err := directory(session.Directory, false); err == nil {
				_ = removeTree(root, current.Directory)
				root.Close()
			}
		}
	}()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := session.Check(ctx); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(meta, 0700); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(current)
	if err != nil {
		return nil, err
	}
	if err := atomicWrite(ctx, filepath.Join(meta, currentFile), raw); err != nil {
		return nil, err
	}
	published = true
	dir, err := os.Open(meta)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		return nil, err
	}
	if old != nil && validGeneration(old.Directory) && old.Directory != current.Directory {
		root, cleanupErr := directory(session.Directory, false)
		if cleanupErr == nil {
			cleanupErr = removeTree(root, old.Directory)
			root.Close()
		}
		if cleanupErr != nil && !errors.Is(cleanupErr, os.ErrNotExist) {
			slog.Warn("old hook generation cleanup failed", "session_id", session.ID, "error", cleanupErr)
		}
	}
	return &current, nil
}

func (s *Service) download(ctx context.Context, token, account, binding string) (catalog, error) {
	items, err := s.Hub.Installed(ctx, token)
	if err != nil {
		return catalog{}, err
	}
	hooks := make(map[string]hubclient.InstalledItem)
	for _, item := range items {
		if item.Kind != "hooks" {
			continue
		}
		if !hubclient.ValidName(item.Name) {
			return catalog{}, ErrInvalid
		}
		if _, duplicate := hooks[item.Name]; duplicate {
			return catalog{}, ErrInvalid
		}
		hooks[item.Name] = item
		if len(hooks) > 12 {
			return catalog{}, ErrInvalid
		}
	}
	names := make([]string, 0, len(hooks))
	for name := range hooks {
		names = append(names, name)
	}
	slices.Sort(names)
	cache := filepath.Join(s.Workspace, ".resource-cache", digest([]byte(account)), "go-hooks")
	var result catalog
	fingerprints := make(map[string]string)
	for _, name := range names {
		item := hooks[name]
		path := filepath.Join(cache, digest([]byte(binding+"\x00"+name+"\x00"+item.Digest))+".zip")
		var raw []byte
		if item.Digest != "" {
			dir, err := directory(cache, false)
			if err == nil {
				raw, _ = readRegular(dir, filepath.Base(path), hubclient.MaxDownload)
				dir.Close()
			}
		}
		if raw == nil {
			raw, err = s.Hub.Download(ctx, token, "hooks", name)
			if err != nil {
				return catalog{}, err
			}
			if item.Digest != "" {
				if err := os.MkdirAll(cache, 0700); err != nil {
					return catalog{}, err
				}
				if err := atomicWrite(ctx, path, raw); err != nil {
					return catalog{}, err
				}
			}
		}
		fingerprints[name] = digest(raw)
		result.packs = append(result.packs, pack{name, raw})
	}
	raw, _ := json.Marshal(fingerprints)
	result.manifest = digest(raw)
	return result, nil
}

func readGeneration(meta string) (*generation, error) {
	dir, err := directory(meta, false)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	raw, err := readRegular(dir, currentFile, manifestLimit)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var current generation
	if json.Unmarshal(raw, &current) != nil || len(current.Binding) != 64 || len(current.Manifest) != 64 ||
		current.Updated.IsZero() || current.Hooks == nil || len(current.Hooks) > 12 ||
		(len(current.Hooks) > 0 && (!validGeneration(current.Directory))) {
		return nil, ErrInvalid
	}
	return &current, nil
}

func stage(ctx context.Context, runtime string, packs []pack, checksums map[string]string) (name string, err error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", err
	}
	name = ".account-hooks-" + hex.EncodeToString(nonce[:])
	root, err := directory(runtime, true)
	if err != nil {
		return "", err
	}
	defer root.Close()
	if err := unix.Mkdirat(int(root.Fd()), name, 0755); err != nil {
		return "", err
	}
	generationName := name
	defer func() {
		if err != nil {
			_ = removeTree(root, generationName)
		}
	}()
	gen, err := descend(root, name, false)
	if err != nil {
		return "", err
	}
	defer gen.Close()
	for _, p := range packs {
		d, err := descend(gen, p.name, true)
		if err != nil {
			return "", err
		}
		extractErr := unpack(ctx, p.raw, d)
		if extractErr == nil {
			raw, readErr := readRegular(d, "hook.json", manifestLimit)
			if readErr != nil || validate(raw) != nil {
				extractErr = ErrInvalid
			} else {
				checksums[p.name] = digest(raw)
				extractErr = d.Sync()
			}
		}
		d.Close()
		if extractErr != nil {
			return "", extractErr
		}
	}
	if err := gen.Sync(); err != nil {
		return "", err
	}
	return name, root.Sync()
}

func readManual(meta, runtime string) (map[string]json.RawMessage, error) {
	result := make(map[string]json.RawMessage)
	dir, err := directory(filepath.Join(meta, "hooks"), false)
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	for _, file := range names {
		name, ok := strings.CutSuffix(file, ".json")
		if !ok || !hubclient.ValidName(name) {
			continue
		}
		raw, err := readRegular(dir, file, manifestLimit)
		if err != nil {
			return nil, err
		}
		var entry struct {
			Source string `json:"source"`
			Digest string `json:"sha256"`
		}
		if json.Unmarshal(raw, &entry) != nil {
			return nil, ErrInvalid
		}
		if entry.Source != "manual" {
			continue
		}
		config, err := checkedManifest(runtime, "hooks", name, entry.Digest)
		if err != nil {
			return nil, err
		}
		result[name] = config
	}
	return result, nil
}

func discover(runtime string, current *generation, manual map[string]json.RawMessage) ([]json.RawMessage, error) {
	for name, hash := range current.Hooks {
		if _, manualWins := manual[name]; manualWins {
			continue
		}
		config, err := checkedManifest(runtime, current.Directory, name, hash)
		if err != nil {
			return nil, err
		}
		manual[name] = config
	}
	return sortedConfigs(manual), nil
}

func validGeneration(name string) bool {
	nonce, ok := strings.CutPrefix(name, ".account-hooks-")
	_, err := hex.DecodeString(nonce)
	return ok && len(nonce) == 32 && err == nil
}

func checkedManifest(runtime, base, name, expected string) (json.RawMessage, error) {
	if (base != "hooks" && !validGeneration(base)) || !hubclient.ValidName(name) || len(expected) != 64 {
		return nil, ErrInvalid
	}
	dir, err := directory(filepath.Join(runtime, base, name), false)
	if err != nil {
		return nil, errors.Join(ErrInvalid, err)
	}
	defer dir.Close()
	raw, err := readRegular(dir, "hook.json", manifestLimit)
	if err != nil || digest(raw) != expected || validate(raw) != nil {
		return nil, ErrInvalid
	}
	return raw, nil
}

func sortedConfigs(configs map[string]json.RawMessage) []json.RawMessage {
	names := make([]string, 0, len(configs))
	for name := range configs {
		names = append(names, name)
	}
	slices.Sort(names)
	result := make([]json.RawMessage, 0, len(names))
	for _, name := range names {
		result = append(result, configs[name])
	}
	return result
}
