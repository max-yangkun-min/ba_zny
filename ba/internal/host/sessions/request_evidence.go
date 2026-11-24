package sessions

import (
	"bytes"
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	requestEvidenceCacheBytes    = 32 << 20
	requestEvidenceCacheSessions = 512
)

type requestEvidenceIndex struct {
	version    messageVersion
	offset     int64
	readRecord bool
	requests   map[string]RequestEvidence
	bytes      int
}

type requestEvidenceCacheEntry struct {
	path  string
	index *requestEvidenceIndex
}

type requestEvidenceFlightKey struct {
	path    string
	version messageVersion
}

type requestEvidenceFlight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	index   *requestEvidenceIndex
	err     error
}

var requestEvidenceCache = struct {
	sync.Mutex
	lru     list.List
	entries map[string]*list.Element
	flights map[requestEvidenceFlightKey]*requestEvidenceFlight
	bytes   int
}{
	entries: make(map[string]*list.Element),
	flights: make(map[requestEvidenceFlightKey]*requestEvidenceFlight),
}

// ReadRequestEvidenceAt requires an existing, complete root journal.
func ReadRequestEvidenceAt(workspace, sessionID, requestID string) (RequestEvidence, error) {
	return ReadRequestEvidenceContextAt(context.Background(), workspace, sessionID, requestID)
}

func ReadRequestEvidenceContextAt(ctx context.Context, workspace, sessionID, requestID string) (RequestEvidence, error) {
	missing := RequestEvidence{RequestID: requestID, Status: "not_found"}
	if err := validateHistorySessionID(sessionID); err != nil {
		return missing, err
	}
	for attempt := 0; ; attempt++ {
		var index *requestEvidenceIndex
		err := withMessageJournal(ctx, workspace, sessionID, func(_ *os.File, _ historyOpenFunc, version messageVersion) error {
			var err error
			index, err = loadRequestEvidenceIndex(ctx, workspace, sessionID, version)
			return err
		})
		if ctx.Err() != nil {
			return missing, ctx.Err()
		}
		if errors.Is(err, ErrPathChanged) && attempt < 2 {
			continue
		}
		if err != nil {
			return missing, err
		}
		if index == nil {
			return missing, os.ErrNotExist
		}
		if result, ok := index.requests[requestID]; ok {
			return result, nil
		}
		return missing, nil
	}
}

func loadRequestEvidenceIndex(ctx context.Context, workspace, id string, version messageVersion) (*requestEvidenceIndex, error) {
	key := requestEvidenceFlightKey{filepath.Join(workspace, id), version}
	return joinRequestEvidenceFlight(ctx, key, func(ctx context.Context, prior *requestEvidenceIndex) (*requestEvidenceIndex, error) {
		return readRequestEvidenceIndex(ctx, workspace, id, version, prior)
	})
}

func joinRequestEvidenceFlight(ctx context.Context, key requestEvidenceFlightKey, read func(context.Context, *requestEvidenceIndex) (*requestEvidenceIndex, error)) (*requestEvidenceIndex, error) {
	cache := &requestEvidenceCache
	cache.Lock()
	var prior *requestEvidenceIndex
	if item := cache.entries[key.path]; item != nil {
		cache.lru.MoveToFront(item)
		prior = item.Value.(requestEvidenceCacheEntry).index
		if prior.version == key.version {
			cache.Unlock()
			return prior, nil
		}
	}
	flight := cache.flights[key]
	if flight == nil {
		shared, cancel := context.WithCancel(context.WithoutCancel(ctx))
		flight = &requestEvidenceFlight{done: make(chan struct{}), cancel: cancel}
		cache.flights[key] = flight
		go func() {
			defer cancel()
			flight.index, flight.err = read(shared, prior)
			cache.Lock()
			if cache.flights[key] == flight {
				delete(cache.flights, key)
				if flight.err == nil {
					storeRequestEvidenceIndex(key.path, flight.index)
				}
			}
			close(flight.done)
			cache.Unlock()
		}()
	}
	flight.waiters++
	cache.Unlock()

	select {
	case <-ctx.Done():
		cache.Lock()
		flight.waiters--
		if flight.waiters == 0 && cache.flights[key] == flight {
			delete(cache.flights, key)
			flight.cancel()
		}
		cache.Unlock()
		return nil, ctx.Err()
	case <-flight.done:
		return flight.index, flight.err
	}
}

// The caller holds requestEvidenceCache's lock.
func storeRequestEvidenceIndex(path string, index *requestEvidenceIndex) {
	cache := &requestEvidenceCache
	if old := cache.entries[path]; old != nil {
		previous := old.Value.(requestEvidenceCacheEntry).index
		if previous.version.identity == index.version.identity &&
			(previous.version.modified > index.version.modified || previous.version.changed > index.version.changed) {
			return
		}
		cache.bytes -= previous.bytes
		cache.lru.Remove(old)
		delete(cache.entries, path)
	}
	if index.bytes > requestEvidenceCacheBytes {
		return
	}
	cache.entries[path] = cache.lru.PushFront(requestEvidenceCacheEntry{path, index})
	cache.bytes += index.bytes
	for cache.bytes > requestEvidenceCacheBytes || cache.lru.Len() > requestEvidenceCacheSessions {
		last := cache.lru.Back()
		item := last.Value.(requestEvidenceCacheEntry)
		cache.bytes -= item.index.bytes
		delete(cache.entries, item.path)
		cache.lru.Remove(last)
	}
}

func readRequestEvidenceIndex(ctx context.Context, workspace, id string, version messageVersion, prior *requestEvidenceIndex) (*requestEvidenceIndex, error) {
	index := &requestEvidenceIndex{version: version, requests: make(map[string]RequestEvidence)}
	// A growing journal keeps its committed prefix. Rewrites that replace the
	// journal or shrink it require a fresh validation starting at byte zero.
	if prior != nil && versionIncludes(version, prior.version) && version.modified >= prior.version.modified {
		index.offset, index.readRecord, index.bytes = prior.offset, prior.readRecord, prior.bytes
		index.requests = maps.Clone(prior.requests)
	}
	scanErr := ErrPathChanged
	err := withMessageJournal(ctx, workspace, id, func(f *os.File, _ historyOpenFunc, current messageVersion) error {
		if versionIncludes(current, version) {
			scanErr = index.scan(ctx, f, id)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	// Reopen to detect replacement as well as truncation during the scan.
	// A failed or changing snapshot must never seed the cache.
	stable := false
	err = withMessageJournal(ctx, workspace, id, func(_ *os.File, _ historyOpenFunc, current messageVersion) error {
		stable = current == version || scanErr == nil && versionIncludes(current, version)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if !stable {
		return nil, ErrPathChanged
	}
	if scanErr != nil {
		return nil, scanErr
	}
	return index, ctx.Err()
}

func (index *requestEvidenceIndex) scan(ctx context.Context, f *os.File, sessionID string) error {
	incomplete := errors.New("request history is incomplete")
	if index.version.size == 0 {
		return incomplete
	}
	var end [1]byte
	if _, err := f.ReadAt(end[:], index.version.size-1); err != nil {
		if errors.Is(err, io.EOF) {
			return ErrPathChanged
		}
		return err
	}
	if end[0] != '\n' {
		return incomplete
	}
	// Share only buffered line framing with the message reader. Every byte in
	// this snapshot must pass the evidence reader's stricter validation.
	err := scanJournalLines(ctx, f, index.offset, index.version.size, 0, func(line []byte, _ messagePosition) error {
		if line[len(line)-1] != '\n' || !utf8.Valid(line) {
			return incomplete
		}
		return index.addRecord(line, sessionID)
	})
	if err != nil {
		return err
	}
	if !index.readRecord {
		return errors.New("request history has no records")
	}
	index.offset = index.version.size
	return nil
}

func (index *requestEvidenceIndex) addRecord(line []byte, sessionID string) error {
	if len(bytes.TrimSpace(line)) == 0 {
		return nil
	}
	var fields struct {
		LogSeq         json.RawMessage `json:"log_seq"`
		Kind           json.RawMessage `json:"kind"`
		Boundary       bool            `json:"import_boundary"`
		ID             json.RawMessage `json:"id"`
		Message        evidenceMessage `json:"message"`
		RequestID      json.RawMessage `json:"client_request_id"`
		RunID          json.RawMessage `json:"input_run_id"`
		PreLLMRejected bool            `json:"pre_llm_rejected"`
		Outcome        string          `json:"status"`
		Execution      json.RawMessage `json:"run_id"`
		Approval       string          `json:"approved_request_id"`
	}
	if err := json.Unmarshal(line, &fields); err != nil {
		return err
	}
	if err := validateStoredLogSeq(fields.LogSeq); err != nil {
		return err
	}
	var kind, recordID string
	_ = json.Unmarshal(fields.Kind, &kind)
	_ = json.Unmarshal(fields.ID, &recordID)
	if !index.readRecord && (kind != "session_header" || recordID != sessionID) {
		return errors.New("request history has no valid session header")
	}
	index.readRecord = true
	if kind == "" {
		return errors.New("request history record has no kind")
	}
	if kind == "truncate" && fields.Boundary {
		index.requests = make(map[string]RequestEvidence)
		index.bytes = 0
	}
	rejected := kind == "run_end" && fields.PreLLMRejected && fields.Outcome == "failed"
	switch {
	case kind == "message":
		if fields.Message.err != nil {
			return fields.Message.err
		}
		if fields.Message.Role == "" {
			return errors.New("request history message has no role")
		}
		if fields.Message.Role != "user" {
			return nil
		}
	case rejected, kind == "plan_update" && fields.Approval != "":
	default:
		return nil
	}
	if len(fields.RequestID) == 0 {
		return nil
	}
	var id string
	if err := json.Unmarshal(fields.RequestID, &id); err != nil {
		return err
	}
	if id == "" || (kind == "plan_update" && fields.Approval != id) {
		return nil
	}
	var run string
	if rejected {
		_ = json.Unmarshal(fields.Execution, &run)
	} else {
		_ = json.Unmarshal(fields.RunID, &run)
	}

	result, exists := index.requests[id]
	if exists {
		index.bytes -= len(result.ExecutionID)
	} else {
		result.RequestID = id
		index.bytes += 128 + len(id)
	}
	if run == "" || (!rejected && recordID == "") || result.Status == "unknown" || result.ExecutionID != "" && result.ExecutionID != run {
		result.Status = "unknown"
		result.Reason = "request_identity_incomplete_or_conflicting"
		result.ExecutionID = ""
		result.PreLLMRejected = false
	} else {
		result.Status = "consumed"
		result.ExecutionID = run
		result.PreLLMRejected = result.PreLLMRejected || rejected
	}
	index.bytes += len(result.ExecutionID)
	index.requests[id] = result
	return nil
}

// Keep only the role while decoding the line. Defer errors until the kind
// is known, since other record kinds do not have a message contract.
type evidenceMessage struct {
	Role string `json:"role"`
	err  error
}

func (m *evidenceMessage) UnmarshalJSON(raw []byte) error {
	m.Role, m.err = "", nil
	if len(raw) > 0 && raw[0] == '{' {
		fields, duplicate := objectFieldViews(raw)
		for key := range fields {
			if key != "role" && strings.EqualFold(key, "role") {
				duplicate = true
				break
			}
		}
		if !duplicate {
			if role := fields["role"]; len(role) != 0 {
				m.err = json.Unmarshal(role, &m.Role)
			}
			return nil
		}
	}
	// Preserve encoding/json's case aliases and duplicate-field behavior.
	var message struct {
		Role string `json:"role"`
	}
	m.err = json.Unmarshal(raw, &message)
	m.Role = message.Role
	return nil
}

type RequestEvidence struct {
	PreLLMRejected bool   `json:"pre_llm_rejected,omitempty"`
	RequestID      string `json:"requestId"`
	Status         string `json:"status"`
	ExecutionID    string `json:"executionId,omitempty"`
	Reason         string `json:"reason,omitempty"`
}
