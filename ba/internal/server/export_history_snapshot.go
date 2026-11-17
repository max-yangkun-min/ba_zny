package server

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

// Pin journals before streaming, then collect their referenced field closure.
// Blobs are immutable and never GC'd. A concurrent append cannot add a dangling
// reference after directory enumeration. Temp files keep large exports off heap.
func prepareExportHistory(files []exportFile) ([]exportFile, func(), error) {
	var opened []*os.File
	cleanup := func() {
		for _, file := range opened {
			name := file.Name()
			file.Close()
			os.Remove(name)
		}
	}
	fail := func(err error) ([]exportFile, func(), error) {
		cleanup()
		return nil, func() {}, err
	}
	result := append([]exportFile(nil), files...)
	seen := map[string]bool{}
	validated := map[string]bool{}
	for _, file := range result {
		seen[file.archivePath] = true
	}
	for i, file := range result {
		rel := filepath.ToSlash(file.relative)
		if rel != "history/session.jsonl" && !(strings.HasPrefix(rel, "history/subagents/") && strings.HasSuffix(rel, ".jsonl")) {
			continue
		}
		source, err := sessions.OpenRegularNoFollow(file.root, file.relative)
		if err != nil {
			return fail(err)
		}
		info, err := source.Stat()
		if err != nil {
			source.Close()
			return fail(err)
		}
		snapshot, err := os.CreateTemp("", "blade-history-export-*.jsonl")
		if err != nil {
			source.Close()
			return fail(err)
		}
		opened = append(opened, snapshot)
		first := sha256.New()
		_, err = io.CopyN(io.MultiWriter(snapshot, first), source, info.Size())
		if err == nil {
			_, err = source.Seek(0, io.SeekStart)
		}
		second := sha256.New()
		if err == nil {
			_, err = io.CopyN(second, source, info.Size())
		}
		source.Close()
		if err != nil || !bytes.Equal(first.Sum(nil), second.Sum(nil)) {
			return fail(errors.Join(err, errors.New("history changed while preparing export")))
		}
		snapshot.Seek(0, io.SeekStart)
		reader := bufio.NewReader(snapshot)
		var committed int64
		for {
			line, readErr := reader.ReadBytes('\n')
			if len(bytes.TrimSpace(line)) > 0 {
				digests, parseErr := sessions.FrozenRunFieldDigests(line)
				if parseErr != nil {
					if readErr == io.EOF && !json.Valid(line) {
						break // An unfinished last append is not committed.
					}
					if json.Valid(line) {
						return fail(parseErr)
					}
					committed += int64(len(line))
					continue // Preserve legacy malformed complete lines.
				}
				for _, digest := range digests {
					historyRoot := filepath.Join(file.root, "history")
					assetRel := "history/run-spec-fields/" + digest + ".json"
					archive := strings.TrimSuffix(file.archivePath, filepath.ToSlash(file.relative)) + assetRel
					if !validated[archive] {
						if err := sessions.ValidateFrozenRunFieldFile(historyRoot, digest); err != nil {
							return fail(err)
						}
						validated[archive] = true
					}
					if !seen[archive] {
						result = append(result, exportFile{
							path: filepath.Join(file.root, filepath.FromSlash(assetRel)), root: file.root,
							relative: filepath.FromSlash(assetRel), archivePath: archive, required: true,
						})
						seen[archive] = true
					} else {
						for j := range result {
							if result[j].archivePath == archive {
								result[j].required = true
							}
						}
					}
				}
			}
			committed += int64(len(line))
			if readErr != nil {
				if readErr != io.EOF {
					return fail(readErr)
				}
				break
			}
		}
		if err := snapshot.Truncate(committed); err != nil {
			return fail(err)
		}
		result[i].snapshot = snapshot
		result[i].required = true
	}
	return result, cleanup, nil
}
