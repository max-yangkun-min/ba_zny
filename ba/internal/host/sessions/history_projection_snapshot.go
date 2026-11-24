package sessions

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
)

const (
	historyProjectionParseVersion = 1
	historyHeadBytes              = 4096
	historyTailBytes              = 65536
)

type historyProjectionSnapshot struct {
	parseVersion int
	version      messageVersion
	offset       int64
	line         int
	head, tail   string
}

func (s historyProjectionSnapshot) reusable(current messageVersion) bool {
	return s.parseVersion == historyProjectionParseVersion &&
		s.version == current && s.offset == current.size
}

// appendPrefix validates at most 68 KiB of old bytes and seeds the fingerprint
// for the next waterline. Whole-journal builds hash their prefix during the scan.
func (s historyProjectionSnapshot) appendPrefix(ctx context.Context, f *os.File, current messageVersion) (*historyPrefix, error) {
	if s.parseVersion != historyProjectionParseVersion || current.identity != s.version.identity ||
		current.size <= s.offset || current.modified < s.version.modified || current.changed < s.version.changed {
		return nil, nil
	}
	read := func(start, size int64) ([]byte, error) {
		if size == 0 {
			return nil, nil
		}
		return readProjectionRecord(ctx, f, messagePosition{offset: start, length: int(size)})
	}
	head, err := read(0, min(s.offset, historyHeadBytes))
	if err != nil {
		return nil, err
	}
	start := max(0, s.offset-historyTailBytes)
	tail, err := read(start, s.offset-start)
	if err != nil {
		return nil, err
	}
	if sha256Hex(head) != s.head || sha256Hex(tail) != s.tail {
		return nil, nil
	}
	prefix := &historyPrefix{}
	prefix.head = append(prefix.head, head...)
	prefix.appendTail(tail)
	return prefix, nil
}

type historyPrefix struct {
	head     []byte
	tail     [historyTailBytes]byte
	tailLen  int
	tailNext int
}

func (p *historyPrefix) append(raw []byte) {
	p.head = append(p.head, raw[:min(len(raw), historyHeadBytes-len(p.head))]...)
	p.appendTail(raw)
}

func (p *historyPrefix) appendTail(raw []byte) {
	if len(raw) >= len(p.tail) {
		copy(p.tail[:], raw[len(raw)-len(p.tail):])
		p.tailLen, p.tailNext = len(p.tail), 0
		return
	}
	count := copy(p.tail[p.tailNext:], raw)
	copy(p.tail[:], raw[count:])
	p.tailNext = (p.tailNext + len(raw)) % len(p.tail)
	p.tailLen = min(p.tailLen+len(raw), len(p.tail))
}

func (p *historyPrefix) fingerprints() (head, tail string) {
	if p.tailLen < len(p.tail) {
		return sha256Hex(p.head), sha256Hex(p.tail[:p.tailLen])
	}
	hash := sha256.New()
	_, _ = hash.Write(p.tail[p.tailNext:])
	_, _ = hash.Write(p.tail[:p.tailNext])
	return sha256Hex(p.head), hex.EncodeToString(hash.Sum(nil))
}

func sha256Hex(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
