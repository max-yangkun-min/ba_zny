package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

const localConnectorPrefix = "connector."

func IsLocalConnector(name string) bool {
	return strings.HasPrefix(name, "connector.personal.") || strings.HasPrefix(name, "connector.builtin.")
}

func ValidConnectorName(name string) bool {
	if !IsLocalConnector(name) {
		return false
	}
	source, slug, ok := strings.Cut(strings.TrimPrefix(name, localConnectorPrefix), ".")
	return ok && (source == "personal" || source == "builtin") && validPackageName(slug)
}

type LocalConnector struct {
	Name, Source, Root, Digest string
	Package                    *Package
}

// Icon uses the same bounded package image reader as entity mentions.
func (c LocalConnector) Icon() string {
	if c.Package == nil {
		return ""
	}
	return packageIcon(Admission{PackageRoot: c.Root, Icon: c.Package.Icon})
}

// LocalConnectors discovers declarations without executing user code. Snapshot
// bytes are server-owned; only the existing sandbox MCP channel executes them.
type LocalConnectors struct {
	packageMu              sync.Mutex
	packages               map[packageKey]*Package
	BuiltinRoot, CacheRoot string
	UserHome               func(context.Context, string) (string, error)
}

func (c *LocalConnectors) source(ctx context.Context, user, source string) (*os.Root, error) {
	if source == "builtin" {
		return os.OpenRoot(c.BuiltinRoot)
	}
	if source != "personal" || c.UserHome == nil {
		return nil, domainError("连接器来源无效")
	}
	home, err := c.UserHome(ctx, user)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(home)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return root.OpenRoot(".blade/connectors")
}

func (c *LocalConnectors) List(ctx context.Context, user string) ([]LocalConnector, error) {
	return c.list(ctx, user, false)
}

// ListForManagement also exposes invalid personal directory names so their
// owner can remove them. Such entries have no package and cannot be executed.
func (c *LocalConnectors) ListForManagement(ctx context.Context, user string) ([]LocalConnector, error) {
	return c.list(ctx, user, true)
}

func (c *LocalConnectors) list(ctx context.Context, user string, includeInvalid bool) ([]LocalConnector, error) {
	items := []LocalConnector{}
	budget := newConnectorBudget()
	for _, source := range []string{"personal", "builtin"} {
		root, err := c.source(ctx, user, source)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		directory, err := root.Open(".")
		if err != nil {
			root.Close()
			return nil, err
		}
		entries, err := connectorRootEntries(ctx, directory, budget)
		directory.Close()
		if err != nil {
			root.Close()
			return nil, err
		}
		for _, entry := range entries {
			if !entry.IsDir() || !validPackageName(entry.Name()) {
				continue
			}
			item, err := c.snapshotWithBudget(ctx, root, user, source, entry.Name(), budget)
			if err != nil {
				var invalid AdmissionError
				if !errors.As(err, &invalid) {
					root.Close()
					return nil, err
				}
				if includeInvalid && source == "personal" {
					items = append(items, LocalConnector{Name: localConnectorPrefix + source + "." + entry.Name(), Source: source})
				}
			}
			if err == nil {
				items = append(items, item)
			}
		}
		root.Close()
	}
	return items, nil
}

// Count every direct entry, including invalid names and files, before admitting
// any package. Sandbox content cannot bypass the catalog budget by being invalid.
func connectorRootEntries(ctx context.Context, directory *os.File, budget *connectorBudget) ([]os.DirEntry, error) {
	entries := []os.DirEntry{}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		batch, err := directory.ReadDir(128)
		if len(entries)+len(batch) > maxConnectorEntries {
			return nil, domainError("连接器目录条目数量超过上限")
		}
		for _, entry := range batch {
			if err := budget.consume(1, len(entry.Name()), 0); err != nil {
				return nil, err
			}
		}
		entries = append(entries, batch...)
		if err == io.EOF {
			return entries, nil
		}
		if err != nil {
			return nil, err
		}
	}
}

func (c *LocalConnectors) Resolve(ctx context.Context, user, name string) (LocalConnector, error) {
	return c.resolveWithBudget(ctx, user, name, newConnectorBudget())
}

func (c *LocalConnectors) resolveWithBudget(ctx context.Context, user, name string, budget *connectorBudget) (LocalConnector, error) {
	source, slug, ok := strings.Cut(strings.TrimPrefix(name, localConnectorPrefix), ".")
	if !IsLocalConnector(name) || !ok || !validPackageName(slug) {
		return LocalConnector{}, domainError("连接器名称无效")
	}
	root, err := c.source(ctx, user, source)
	if err != nil {
		return LocalConnector{}, err
	}
	defer root.Close()
	return c.snapshotWithBudget(ctx, root, user, source, slug, budget)
}

func (c *LocalConnectors) snapshot(ctx context.Context, parent *os.Root, user, source, slug string) (LocalConnector, error) {
	return c.snapshotWithBudget(ctx, parent, user, source, slug, newConnectorBudget())
}

func (c *LocalConnectors) snapshotWithBudget(ctx context.Context, parent *os.Root, user, source, slug string, budget *connectorBudget) (LocalConnector, error) {
	return c.snapshotDirectoryWithBudget(ctx, parent, user, source, slug, slug, budget)
}

func (c *LocalConnectors) snapshotDirectory(ctx context.Context, parent *os.Root, user, source, directory, slug string) (LocalConnector, error) {
	return c.snapshotDirectoryWithBudget(ctx, parent, user, source, directory, slug, newConnectorBudget())
}

func (c *LocalConnectors) snapshotDirectoryWithBudget(ctx context.Context, parent *os.Root, user, source, directory, slug string, budget *connectorBudget) (LocalConnector, error) {
	info, err := parent.Lstat(directory)
	if err != nil {
		return LocalConnector{}, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return LocalConnector{}, domainError("连接器目录无效")
	}
	root, err := parent.OpenRoot(directory)
	if err != nil {
		return LocalConnector{}, err
	}
	defer root.Close()
	// Check current bytes through the authenticated descriptor. Unchanged
	// packages reuse the private snapshot without creating any staging files.
	value, err := connectorFilesWithBudget(ctx, root, "", budget)
	if err != nil {
		return LocalConnector{}, err
	}
	owner := sha256.Sum256([]byte(user))
	name := localConnectorPrefix + source + "." + slug
	base := filepath.Join(c.CacheRoot, hex.EncodeToString(owner[:]), name)
	cached := filepath.Join(base, value)
	if info, statErr := os.Stat(cached); statErr == nil && info.IsDir() {
		pkg, err := c.loadSnapshotPackage(cached, value, slug, source)
		if err != nil {
			return LocalConnector{}, err
		}
		return LocalConnector{Name: name, Source: source, Root: cached, Digest: value, Package: pkg}, nil
	} else if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return LocalConnector{}, statErr
	}
	if err := os.MkdirAll(c.CacheRoot, 0700); err != nil {
		return LocalConnector{}, err
	}
	temporary, err := os.MkdirTemp(c.CacheRoot, ".prepare-")
	if err != nil {
		return LocalConnector{}, err
	}
	defer os.RemoveAll(temporary)
	// A new package needs a private copy. Hash the copied bytes again so an
	// edit between the two passes cannot publish a snapshot under an old digest.
	value, err = connectorFilesWithBudget(ctx, root, temporary, budget)
	if err != nil {
		return LocalConnector{}, err
	}
	pkg, err := loadConnectorPackage(temporary, slug, source)
	if err != nil {
		return LocalConnector{}, err
	}
	if err := os.MkdirAll(base, 0700); err != nil {
		return LocalConnector{}, err
	}
	destination := filepath.Join(base, value)
	if err := os.Rename(temporary, destination); err != nil {
		if info, statErr := os.Stat(destination); statErr != nil || !info.IsDir() {
			return LocalConnector{}, err
		}
	}
	c.rememberPackage(destination, value, slug, pkg)
	return LocalConnector{Name: name, Source: source, Root: destination, Digest: value, Package: pkg}, nil
}

// connectorFiles fingerprints all content, including modes and empty directories.
// With a target it also materializes those exact bytes; links remain forbidden.
const maxConnectorEntries = 4096
const maxConnectorMetadata = 1 << 20

// The payload cap reserves 16 MiB of the runtime's 64 MiB tar limit for the
// bounded 4096 entry headers, padding and at most 1 MiB of path metadata.
const maxConnectorPayload = 48 << 20

var errConnectorBudget = errors.New("连接器目录总量超过单次检查上限")

type connectorBudget struct {
	entries, metadata int
	bytes             int64
}

func newConnectorBudget() *connectorBudget {
	return &connectorBudget{entries: 16384, metadata: 4 << 20, bytes: 256 << 20}
}
func (b *connectorBudget) consume(entries, metadata int, size int64) error {
	if entries > b.entries || metadata > b.metadata || size > b.bytes {
		return errConnectorBudget
	}
	b.entries -= entries
	b.metadata -= metadata
	b.bytes -= size
	return nil
}

func connectorFiles(ctx context.Context, root *os.Root, target string) (string, error) {
	return connectorFilesWithBudget(ctx, root, target, newConnectorBudget())
}

func connectorFilesWithBudget(ctx context.Context, root *os.Root, target string, budget *connectorBudget) (string, error) {
	digest := sha256.New()
	var total int64
	entries, metadata := 0, 0
	stack := []string{"."}
	for len(stack) > 0 {
		name := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if err := ctx.Err(); err != nil {
			return "", err
		}
		info, err := root.Lstat(name)
		if err != nil {
			return "", err
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			return "", domainError("连接器包只能包含普通文件和目录")
		}
		mode := info.Mode().Perm()
		if info.IsDir() {
			if name != "." {
				fmt.Fprintf(digest, "dir\x00%s\x00%d\x00", name, mode)
				if target != "" {
					if err := os.MkdirAll(filepath.Join(target, name), 0700); err != nil {
						return "", err
					}
				}
			}
			directory, err := openConnectorFile(root, name)
			if err != nil {
				return "", err
			}
			names := []string{}
			for {
				batch, readErr := directory.ReadDir(128)
				for _, entry := range batch {
					child := filepath.Join(name, entry.Name())
					entries++
					metadata += len(child)
					if entries > maxConnectorEntries || metadata > maxConnectorMetadata {
						directory.Close()
						return "", domainError("连接器包文件目录数量或路径元数据超过上限")
					}
					if err := budget.consume(1, len(child), 0); err != nil {
						directory.Close()
						return "", err
					}
					names = append(names, child)
				}
				if readErr == io.EOF {
					break
				}
				if readErr != nil {
					directory.Close()
					return "", readErr
				}
			}
			if err := directory.Close(); err != nil {
				return "", err
			}
			// Match WalkDir's stable DFS order without holding directory descriptors
			// or reading an unbounded directory before applying the entry budget.
			sort.Sort(sort.Reverse(sort.StringSlice(names)))
			stack = append(stack, names...)
			continue
		}
		if info.Size() > 32<<20 {
			return "", domainError("连接器文件超过上限")
		}
		if total+info.Size() > maxConnectorPayload {
			return "", domainError("连接器包超过上限")
		}
		if err := budget.consume(0, 0, info.Size()); err != nil {
			return "", err
		}
		count, hash, err := connectorFile(root, name, target, mode)
		if err != nil {
			return "", err
		}
		// Account for a file that grew after stat; each read is independently bounded.
		if count > info.Size() {
			if err := budget.consume(0, 0, count-info.Size()); err != nil {
				return "", err
			}
		}
		total += count
		if count > 32<<20 || total > maxConnectorPayload {
			return "", domainError("连接器包超过上限")
		}
		fmt.Fprintf(digest, "file\x00%s\x00%d\x00%d\x00%s\x00", name, mode, count, hash)
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func connectorFile(root *os.Root, name, target string, mode os.FileMode) (int64, string, error) {
	file, err := openConnectorFile(root, name)
	if err != nil {
		return 0, "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return 0, "", err
	}
	if !info.Mode().IsRegular() {
		return 0, "", domainError("连接器包只能包含普通文件")
	}
	hash := sha256.New()
	var writer io.Writer = hash
	var out *os.File
	if target != "" {
		out, err = os.OpenFile(filepath.Join(target, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err != nil {
			return 0, "", err
		}
		writer = io.MultiWriter(out, hash)
	}
	count, err := io.Copy(writer, io.LimitReader(file, 32<<20+1))
	var closeErr error
	if out != nil {
		closeErr = out.Close()
	}
	if err != nil {
		return 0, "", err
	}
	if closeErr != nil {
		return 0, "", closeErr
	}
	return count, hex.EncodeToString(hash.Sum(nil)), nil
}

func loadConnectorPackage(root, slug, source string) (*Package, error) {
	pkg, err := LoadConnectorPackage(root, slug)
	if err != nil {
		var pathErr *os.PathError
		if errors.As(err, &pathErr) && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		return nil, domainError("连接器包声明无效")
	}
	if pkg.Connector == nil {
		return nil, domainError("连接器包缺少连接声明")
	}
	for serverName, server := range pkg.Servers {
		if server.Type == "builtin" && !BuiltinConnectorAllowsServer(source, slug, serverName) {
			return nil, domainError("此连接器不能使用平台内部服务")
		}
	}
	if auth := pkg.Connector.Authorization; auth != nil && (auth.Type == "device" || auth.Type == "managed") {
		d, ok := managedconnectors.Lookup("connector." + source + "." + slug)
		if source != "builtin" || !ok || auth.Type != d.Authorization {
			return nil, domainError("托管授权仅适用于注册的内置连接器")
		}
	}

	return pkg, nil
}

// ValidateStaged reads only this owner's temporary save directory, using the
// same snapshot and package validation as normal discovery/admission.
func (c *LocalConnectors) ValidateStaged(ctx context.Context, user, directory, slug string) (LocalConnector, error) {
	if !strings.HasPrefix(directory, ".save-") || filepath.Base(directory) != directory || len(directory) > 80 || !validPackageName(slug) {
		return LocalConnector{}, domainError("连接器暂存目录无效")
	}
	root, err := c.source(ctx, user, "personal")
	if err != nil {
		return LocalConnector{}, err
	}
	defer root.Close()
	return c.snapshotDirectory(ctx, root, user, "personal", directory, slug)
}

// Snapshot roots are private and content-addressed. Mutable source bytes are
// still fingerprinted by Resolve; only parsing immutable snapshots is cached.
func (c *LocalConnectors) loadSnapshotPackage(root, digest, slug, source string) (*Package, error) {
	key := packageKey{root, digest, slug}
	c.packageMu.Lock()
	defer c.packageMu.Unlock()
	if pkg := c.packages[key]; pkg != nil {
		return pkg, nil
	}
	pkg, err := loadConnectorPackage(root, slug, source)
	if err != nil {
		return nil, err
	}
	c.cachePackage(key, pkg)
	return pkg, nil
}
func (c *LocalConnectors) rememberPackage(root, digest, slug string, pkg *Package) {
	c.packageMu.Lock()
	defer c.packageMu.Unlock()
	c.cachePackage(packageKey{root, digest, slug}, pkg)
}
func (c *LocalConnectors) cachePackage(key packageKey, pkg *Package) {
	if len(c.packages) >= 256 {
		c.packages = nil
	}
	if c.packages == nil {
		c.packages = map[packageKey]*Package{}
	}
	c.packages[key] = pkg
}
