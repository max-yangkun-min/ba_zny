package sessions

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type StorageActivity interface {
	ActiveSessions(context.Context, []string) (map[string]bool, error)
}

type StorageGovernance struct {
	DB        *sql.DB
	Workspace string
	Activity  StorageActivity
}

type StorageFilter struct {
	MinBytes     int64
	InactiveDays int
	UserID       string
	OnlyLegacy   bool
	Limit        int
}

type StorageSize struct {
	TotalBytes         int64 `json:"total_bytes"`
	JSONLBytes         int64 `json:"jsonl_bytes"`
	ToolResultsBytes   int64 `json:"tool_results_bytes"`
	MediaBytes         int64 `json:"media_bytes"`
	RunSpecFieldsBytes int64 `json:"run_spec_fields_bytes"`
	OtherBytes         int64 `json:"other_bytes"`
}

type StorageSession struct {
	ID         string `json:"session_id"`
	Title      string `json:"title"`
	UserID     string `json:"user_id"`
	UserName   string `json:"user_name"`
	LastActive string `json:"last_active_at"`
	Running    bool   `json:"running"`
	Legacy     bool   `json:"is_legacy_candidate"`
	StorageSize
}

type StorageUser struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type StorageScan struct {
	Summary struct {
		Scanned        int   `json:"scanned_sessions"`
		Matched        int   `json:"matched_sessions"`
		TotalBytes     int64 `json:"total_bytes"`
		MatchedBytes   int64 `json:"matched_bytes"`
		RunningMatched int   `json:"running_matched"`
	} `json:"summary"`
	Items []StorageSession `json:"items"`
	Users []StorageUser    `json:"users"`
}

// Size counts regular files in the session state directory. Workspace links
// and other symlinks are not followed, so shared files are never counted here.
func (s StorageGovernance) Size(ctx context.Context, id string) (StorageSize, error) {
	var size StorageSize
	if err := validateHistorySessionID(id); err != nil {
		return size, err
	}
	root, err := os.OpenRoot(s.Workspace)
	if err != nil {
		return size, err
	}
	defer root.Close()
	info, err := root.Lstat(id)
	if errors.Is(err, os.ErrNotExist) {
		return size, nil
	}
	if err != nil {
		return size, err
	}
	if !info.IsDir() {
		return size, ErrPathOutsideRoot
	}
	history := filepath.ToSlash(filepath.Join(id, ".blade", "history")) + "/"
	err = fs.WalkDir(root.FS(), id, func(path string, entry fs.DirEntry, err error) error {
		if errors.Is(err, os.ErrNotExist) {
			return nil // A live writer can replace an asset during a scan.
		}
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		info, err := entry.Info()
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		n := info.Size()
		size.TotalBytes += n
		asset, inHistory := strings.CutPrefix(path, history)
		switch {
		case inHistory && asset == "session.jsonl":
			size.JSONLBytes += n
		case inHistory && strings.HasPrefix(asset, "tool-results/"):
			size.ToolResultsBytes += n
		case inHistory && strings.HasPrefix(asset, "media/"):
			size.MediaBytes += n
		case inHistory && strings.HasPrefix(asset, "run-spec-fields/"):
			size.RunSpecFieldsBytes += n
		default:
			size.OtherBytes += n
		}
		return nil
	})
	return size, err
}

func (s StorageGovernance) Scan(ctx context.Context, filter StorageFilter) (StorageScan, error) {
	return s.scan(ctx, filter, s.Size)
}

func (s StorageGovernance) scan(ctx context.Context, filter StorageFilter, size func(context.Context, string) (StorageSize, error)) (StorageScan, error) {
	scan := StorageScan{Items: []StorageSession{}, Users: []StorageUser{}}
	users := make(map[string]string)
	rows, err := s.DB.QueryContext(ctx, `
SELECT s.id, COALESCE(s.intent,''), COALESCE(s.user_id,''),
       COALESCE(NULLIF(u.display_name,''), NULLIF(u.username,''), s.user_id, ''),
       s.updated_at, s.status
FROM sessions s LEFT JOIN users u ON u.id=s.user_id`)
	if err != nil {
		return scan, err
	}
	defer rows.Close()
	cutoff := time.Now().AddDate(0, 0, -filter.InactiveDays)
	var sessions []StorageSession
	for rows.Next() {
		var item StorageSession
		var status string
		if err := rows.Scan(&item.ID, &item.Title, &item.UserID, &item.UserName, &item.LastActive, &status); err != nil {
			return scan, err
		}
		item.Running = status == "running"
		sessions = append(sessions, item)
	}
	if err := rows.Err(); err != nil {
		return scan, err
	}
	if err := rows.Close(); err != nil {
		return scan, err
	}
	for _, item := range sessions {
		if item.UserID != "" {
			users[item.UserID] = item.UserName
		}
		item.StorageSize, err = size(ctx, item.ID)
		if err != nil {
			return scan, fmt.Errorf("stat session %q: %w", item.ID, err)
		}
		scan.Summary.Scanned++
		scan.Summary.TotalBytes += item.TotalBytes
		item.Legacy = item.JSONLBytes >= 1<<20 &&
			(item.RunSpecFieldsBytes == 0 || item.JSONLBytes > item.TotalBytes/2)
		if item.TotalBytes < filter.MinBytes || (filter.UserID != "" && item.UserID != filter.UserID) ||
			(filter.OnlyLegacy && !item.Legacy) {
			continue
		}
		if filter.InactiveDays > 0 {
			activeAt, err := time.Parse(time.RFC3339Nano, item.LastActive)
			if err != nil || activeAt.After(cutoff) {
				continue
			}
		}
		scan.Summary.MatchedBytes += item.TotalBytes
		scan.Items = append(scan.Items, item)
	}
	for start := 0; start < len(scan.Items); start += 500 {
		batch := scan.Items[start:min(start+500, len(scan.Items))]
		ids := make([]string, len(batch))
		for i := range batch {
			ids[i] = batch[i].ID
		}
		active, err := s.Activity.ActiveSessions(ctx, ids)
		if err != nil {
			return scan, err
		}
		for i := range batch {
			batch[i].Running = batch[i].Running || active[batch[i].ID]
			if batch[i].Running {
				scan.Summary.RunningMatched++
			}
		}
	}
	scan.Summary.Matched = len(scan.Items)
	sort.Slice(scan.Items, func(i, j int) bool {
		if scan.Items[i].TotalBytes != scan.Items[j].TotalBytes {
			return scan.Items[i].TotalBytes > scan.Items[j].TotalBytes
		}
		return scan.Items[i].ID < scan.Items[j].ID
	})
	scan.Items = scan.Items[:min(filter.Limit, len(scan.Items))]
	for id, name := range users {
		scan.Users = append(scan.Users, StorageUser{ID: id, Name: name})
	}
	sort.Slice(scan.Users, func(i, j int) bool {
		if scan.Users[i].Name == scan.Users[j].Name {
			return scan.Users[i].ID < scan.Users[j].ID
		}
		return scan.Users[i].Name < scan.Users[j].Name
	})
	return scan, nil
}

func (s StorageGovernance) CheckIdle(ctx context.Context, id string) error {
	var status string
	if err := s.DB.QueryRowContext(ctx, "SELECT status FROM sessions WHERE id=$1", id).Scan(&status); err != nil {
		return err
	}
	if status == "running" {
		return ErrHistoryBusy
	}
	active, err := s.Activity.ActiveSessions(ctx, []string{id})
	if err == nil && active[id] {
		return ErrHistoryBusy
	}
	return err
}

// Compact obtains the writer's exact lock without opening OpenWriter's
// repair-and-load path. A damaged journal must be left intact for recovery.
func (s StorageGovernance) Compact(ctx context.Context, id string) (before, after int64, err error) {
	guard, err := TryHistoryGuard(s.Workspace, id)
	if err != nil {
		return 0, 0, err
	}
	defer guard.Close()
	if err := s.CheckIdle(ctx, id); err != nil {
		return 0, 0, err
	}
	if err := removeWindowCheckpoint(guard.root); err != nil {
		return 0, 0, err
	}
	initial, err := s.Size(ctx, id)
	if err != nil {
		return 0, 0, err
	}
	compactErr := s.compactLocked(ctx, guard.root, id)
	final, err := s.Size(ctx, id)
	if err != nil {
		return initial.TotalBytes, initial.TotalBytes, errors.Join(compactErr, err)
	}
	return initial.TotalBytes, final.TotalBytes, compactErr
}

func (s StorageGovernance) compactLocked(ctx context.Context, root *os.Root, id string) error {
	for _, dir := range []string{"tool-results", "media", "run-spec-fields"} {
		info, err := root.Lstat(dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return ErrPathOutsideRoot
		}
	}
	input, err := OpenRegularNoFollow(root.Name(), "session.jsonl")
	if err != nil {
		return err
	}
	defer input.Close()
	temp := ".storage-compact-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	output, err := root.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(temp)
	defer output.Close()

	reader, writer := bufio.NewReader(input), bufio.NewWriter(output)
	assets := Writer{root: root, sessionID: id, deferSync: true}
	var readLines, writtenLines, lastSeq uint64
	changed := false
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		line, readErr := reader.ReadBytes('\n')
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return readErr
		}
		if len(line) == 0 {
			break
		}
		readLines++
		var entry Entry
		if err := json.Unmarshal(line, &entry); err != nil {
			return fmt.Errorf("invalid history line %d: %w", readLines, err)
		}
		seq := entry.LogSeq
		if seq == 0 {
			seq = readLines
		}
		if seq < readLines || seq <= lastSeq {
			return fmt.Errorf("invalid log sequence on history line %d", readLines)
		}
		lastSeq = seq

		// Leave unrelated records byte-identical, even when their fields have
		// unusual JSON spelling. The writer helpers own the asset formats.
		images := imageNodeType.Match(line)
		needsRewrite := images || entry.Kind == "run_start" || (externalizedKind(entry.Kind) && len(entry.Message) > 10*1024)
		if needsRewrite {
			before, err := json.Marshal(entry)
			if err != nil {
				return err
			}
			entry, err = assets.externalizeEntry(entry)
			if err != nil {
				return err
			}
			if err := assets.freezeRunSpecFields(&entry); err != nil {
				return err
			}
			after, err := json.Marshal(entry)
			if err != nil {
				return err
			}
			if !bytes.Equal(before, after) {
				changed = true
				if line[len(line)-1] == '\n' {
					after = append(after, '\n')
				}
				line = after
			}
		}
		if !json.Valid(line) {
			return fmt.Errorf("invalid output on history line %d", readLines)
		}
		if _, err := writer.Write(line); err != nil {
			return err
		}
		writtenLines++
		if errors.Is(readErr, io.EOF) {
			break
		}
	}
	if readLines != writtenLines {
		return errors.New("history line count changed")
	}
	if !changed {
		return nil
	}
	if err := assets.flushDeferredSync(); err != nil {
		return err
	}
	if err := writer.Flush(); err != nil {
		return err
	}
	if err := output.Sync(); err != nil {
		return err
	}
	if err := output.Close(); err != nil {
		return err
	}
	// Invalidate before replacing so a database failure leaves the journal
	// untouched. Readers also compare the inode and rebuild on replacement.
	if _, err := s.DB.ExecContext(ctx, "DELETE FROM session_history_projection WHERE session_id=$1", id); err != nil {
		return err
	}
	backup := temp + ".original"
	if err := root.Link("session.jsonl", backup); err != nil {
		return err
	}
	if err := root.Rename(temp, "session.jsonl"); err != nil {
		return errors.Join(err, root.Remove(backup))
	}
	if err = syncRootDir(root); err == nil {
		err = root.Remove(backup)
	}
	if err != nil {
		if restoreErr := root.Rename(backup, "session.jsonl"); restoreErr != nil {
			return errors.Join(err, restoreErr)
		}
		return errors.Join(err, syncRootDir(root))
	}
	return nil
}

func (w *Writer) writeAsset(name string, data []byte) error {
	if !w.deferSync {
		return atomicImageWrite(w.root, name, data)
	}
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		return err
	}
	temp := filepath.Join(filepath.Dir(name), ".asset-"+hex.EncodeToString(random)+".tmp")
	file, err := w.root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err = file.Write(data); err != nil {
		_ = file.Close()
		_ = w.root.Remove(temp)
		return err
	}
	if err = file.Close(); err != nil {
		_ = w.root.Remove(temp)
		return err
	}
	if err = w.root.Rename(temp, name); err != nil {
		_ = w.root.Remove(temp)
		return err
	}
	w.pendingSync = append(w.pendingSync, name)
	return nil
}

func (w *Writer) flushDeferredSync() error {
	if len(w.pendingSync) == 0 {
		return nil
	}
	dirs := make(map[string]struct{})
	for _, name := range w.pendingSync {
		dirs[filepath.Dir(name)] = struct{}{}
	}
	workers := min(8, len(w.pendingSync))
	jobs := make(chan string, len(w.pendingSync))
	for _, name := range w.pendingSync {
		jobs <- name
	}
	close(jobs)
	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		firstErr error
	)
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for name := range jobs {
				file, err := w.root.Open(name)
				if err == nil {
					err = file.Sync()
					if closeErr := file.Close(); err == nil {
						err = closeErr
					}
				}
				if err != nil {
					mu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					mu.Unlock()
				}
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	for dir := range dirs {
		sub, err := w.root.OpenRoot(dir)
		if err != nil {
			return err
		}
		err = syncRootDir(sub)
		closeErr := sub.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	w.pendingSync = nil
	return syncRootDir(w.root)
}
