package sessions

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"unicode/utf8"
)

const runResultChunkSize int64 = 64 << 10

var runEndLiteral = []byte("run_end")

// ReadRunResultAt returns the latest durable run_end entry for runID from the
// root session journal by scanning backward in fixed-size chunks without
// unmarshaling unrelated messages, allocating the full history buffer, or
// opening externalized tool-results files.
func ReadRunResultAt(workspace, sessionID, runID string) (*Entry, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, err
	}
	var found *Entry
	err := withSessionHistoryOpenAt(workspace, sessionID, func(open historyOpenFunc) error {
		f, err := open("session.jsonl")
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		defer f.Close()

		if runID == "" {
			return nil
		}
		entry, err := scanRunResultBackward(f, runID)
		if err != nil {
			return err
		}
		found = entry
		return nil
	})
	if err != nil {
		return nil, err
	}
	return found, nil
}

func scanRunResultBackward(f *os.File, runID string) (*Entry, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	size := info.Size()
	if size <= 0 {
		return nil, nil
	}

	runIDBytes := []byte(runID)
	bufSize := runResultChunkSize
	if size < bufSize {
		bufSize = size
	}
	buf := make([]byte, bufSize)
	var tail []byte
	var boundary []byte
	var longLine []byte

	processLine := func(rawLine []byte, terminatedByNewline bool) (*Entry, error) {
		if !utf8.Valid(rawLine) {
			if !terminatedByNewline {
				// Live root log tolerance: a killed writer can leave half a
				// multibyte rune after the last newline.
				return nil, nil
			}
			return nil, errors.New("session history is not valid UTF-8")
		}
		if !lineMayMatchRunEnd(rawLine, runIDBytes) {
			return nil, nil
		}
		entry, ok, err := decodeHistoryLine(rawLine, 0)
		if err != nil {
			return nil, err
		}
		if !ok || entry.Kind != "run_end" {
			return nil, nil
		}
		var id string
		if err := json.Unmarshal(entry.Extra["run_id"], &id); err != nil || id != runID {
			return nil, nil
		}
		return &entry, nil
	}

	offset := size
	terminatedByNewline := false

	for offset > 0 {
		chunkStart := offset - runResultChunkSize
		if chunkStart < 0 {
			chunkStart = 0
		}
		chunkLen := int(offset - chunkStart)
		chunk := buf[:chunkLen]
		if err := readFullAt(f, chunk, chunkStart); err != nil {
			return nil, err
		}

		lastNL := bytes.LastIndexByte(chunk, '\n')
		if lastNL < 0 {
			// Current line spans the entire chunk. Seek backward without
			// quadratic copying to locate the start of this long line.
			lineEnd := offset + int64(len(tail))
			tail = tail[:0]
			lineTerm := terminatedByNewline
			scanOffset := chunkStart
			lineStart := int64(0)
			var prefixChunk []byte
			prefixNL := -1

			for scanOffset > 0 {
				prevStart := scanOffset - runResultChunkSize
				if prevStart < 0 {
					prevStart = 0
				}
				prevLen := int(scanOffset - prevStart)
				prevChunk := buf[:prevLen]
				if err := readFullAt(f, prevChunk, prevStart); err != nil {
					return nil, err
				}
				if idx := bytes.LastIndexByte(prevChunk, '\n'); idx >= 0 {
					lineStart = prevStart + int64(idx) + 1
					prefixChunk = prevChunk
					prefixNL = idx
					chunkStart = prevStart
					break
				}
				scanOffset = prevStart
			}

			longLen := int(lineEnd - lineStart)
			if cap(longLine) < longLen {
				longLine = make([]byte, longLen)
			} else {
				longLine = longLine[:longLen]
			}
			if err := readFullAt(f, longLine, lineStart); err != nil {
				return nil, err
			}
			if entry, err := processLine(longLine, lineTerm); err != nil || entry != nil {
				return entry, err
			}
			if prefixNL < 0 {
				break
			}
			terminatedByNewline = true
			chunk = prefixChunk
			lastNL = prefixNL
		} else {
			suffix := chunk[lastNL+1:]
			var combined []byte
			if len(tail) == 0 {
				combined = suffix
			} else {
				need := len(suffix) + len(tail)
				if cap(boundary) < need {
					boundary = make([]byte, 0, need)
				}
				boundary = append(boundary[:0], suffix...)
				boundary = append(boundary, tail...)
				combined = boundary
				tail = tail[:0]
			}
			lineTerm := terminatedByNewline
			terminatedByNewline = true
			if len(combined) > 0 {
				if entry, err := processLine(combined, lineTerm); err != nil || entry != nil {
					return entry, err
				}
			}
		}

		rem := chunk[:lastNL]
		for len(rem) > 0 {
			idx := bytes.LastIndexByte(rem, '\n')
			if idx >= 0 {
				line := rem[idx+1:]
				if len(line) > 0 {
					if entry, err := processLine(line, true); err != nil || entry != nil {
						return entry, err
					}
				}
				if idx == 0 {
					rem = nil
					break
				}
				rem = rem[:idx]
				continue
			}
			if chunkStart == 0 {
				if entry, err := processLine(rem, true); err != nil || entry != nil {
					return entry, err
				}
			} else {
				tail = append(tail[:0], rem...)
			}
			break
		}

		offset = chunkStart
	}

	if len(tail) > 0 {
		if entry, err := processLine(tail, terminatedByNewline); err != nil || entry != nil {
			return entry, err
		}
	}
	return nil, nil
}

func readFullAt(f *os.File, dst []byte, offset int64) error {
	for len(dst) > 0 {
		n, err := f.ReadAt(dst, offset)
		dst = dst[n:]
		offset += int64(n)
		if err != nil {
			if errors.Is(err, io.EOF) && len(dst) == 0 {
				return nil
			}
			return err
		}
	}
	return nil
}

// lineMayMatchRunEnd rejects lines that cannot decode to kind=="run_end" for
// runID without invoking json.Unmarshal. Standard Go HTML/control escapes such
// as \u003c, \u003e, \u0026, \u001b, and \u2028 do not match \u005/\u006/\u007,
// avoiding false positives on large message bodies.
func lineMayMatchRunEnd(rawLine, runIDBytes []byte) bool {
	if !bytes.Contains(rawLine, runEndLiteral) && !hasRunEndUnicodeEscape(rawLine) {
		return false
	}
	if !bytes.Contains(rawLine, runIDBytes) && !bytes.Contains(rawLine, []byte(`\u00`)) {
		return false
	}
	return true
}

func hasRunEndUnicodeEscape(rawLine []byte) bool {
	return bytes.Contains(rawLine, []byte(`\u005`)) ||
		bytes.Contains(rawLine, []byte(`\u006`)) ||
		bytes.Contains(rawLine, []byte(`\u007`))
}
