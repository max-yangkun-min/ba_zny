package sessions

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"
)

// MessageHistoryQuery selects raw root records. Recovery records are returned
// separately so the HTTP boundary can remove internal run configuration.
type MessageHistoryQuery struct {
	RunID, ToolCallID string
	Inputs            bool
}

type messageVersion struct {
	identity                string
	size, modified, changed int64
}

type messagePosition struct {
	offset       int64
	length, line int
}

type messageRecord struct {
	messagePosition
	id, parent, kind, target                string
	inputRun, run, role, dataTool           string
	tools                                   []string
	deprecatedIDs                           []string
	totalTokens                             string
	inactive, recovery, rootPlan, childLoop bool
}

type messageIndex struct {
	offset                                 int64 // End of the last newline, even when the final record is readable.
	line                                   int
	records                                []messageRecord
	nodes, annotations, inputs, recoveries []int
	runEnds                                []int
	byRun, byTool, answers                 map[string][]int
	rank                                   map[int]int
	activeBranch                           string
	latestPlan                             messagePosition
	liveErr                                error
}

type messageFlightKey struct {
	path        string
	version     messageVersion
	full, owner bool
	projection  *sql.DB
}

type messageFlight struct {
	done     chan struct{}
	cancel   context.CancelFunc
	refs     int
	index    *messageIndex
	response [][]byte
	err      error
}

var messageHistoryFlights = struct {
	sync.Mutex
	flights map[messageFlightKey]*messageFlight
}{flights: make(map[messageFlightKey]*messageFlight)}

func joinMessageFlight(ctx context.Context, key messageFlightKey, work func(context.Context, *messageFlight)) (*messageFlight, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	c := &messageHistoryFlights
	c.Lock()
	flight := c.flights[key]
	if flight == nil {
		shared, cancel := context.WithCancel(context.WithoutCancel(ctx))
		flight = &messageFlight{done: make(chan struct{}), cancel: cancel}
		c.flights[key] = flight
		go func() {
			defer cancel()
			work(shared, flight)
			c.Lock()
			if c.flights[key] == flight {
				delete(c.flights, key)
			}
			close(flight.done)
			c.Unlock()
		}()
	}
	flight.refs++
	c.Unlock()
	select {
	case <-ctx.Done():
		c.Lock()
		flight.refs--
		if flight.refs == 0 && c.flights[key] == flight {
			delete(c.flights, key)
			flight.cancel()
		}
		c.Unlock()
		return nil, ctx.Err()
	case <-flight.done:
		return flight, flight.err
	}
}

func withMessageJournal(ctx context.Context, workspace, id string, read func(*os.File, historyOpenFunc, messageVersion) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return withSessionHistoryOpenAt(workspace, id, func(open historyOpenFunc) error {
		f, err := open("session.jsonl")
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		defer f.Close()
		version, err := messageJournalVersion(f)
		if err != nil {
			return err
		}
		return read(f, open, version)
	})
}

func messageJournalVersion(f *os.File) (messageVersion, error) {
	info, err := f.Stat()
	if err != nil {
		return messageVersion{}, err
	}
	identity, err := historyFileIdentity(f, info)
	if err != nil {
		return messageVersion{}, err
	}
	_, _, changed, _ := cacheFileSystemIdentity(info)
	return messageVersion{identity, info.Size(), info.ModTime().UnixNano(), changed}, nil
}

func versionIncludes(current, snapshot messageVersion) bool {
	return current == snapshot || current.identity == snapshot.identity && current.size > snapshot.size
}

type historyContextReader struct {
	context.Context
	io.Reader
}

func (r historyContextReader) Read(p []byte) (int, error) {
	if err := r.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p[:min(len(p), 64<<10)])
}

// scanJournalLines keeps only one physical line in memory and freezes the read
// at the size observed when the journal was opened.
func scanJournalLines(ctx context.Context, f *os.File, start, end int64, line int, visit func([]byte, messagePosition) error) error {
	reader := bufio.NewReaderSize(historyContextReader{ctx, io.NewSectionReader(f, start, end-start)}, 64<<10)
	var long []byte
	for start < end {
		if err := ctx.Err(); err != nil {
			return err
		}
		fragment, err := reader.ReadSlice('\n')
		if err == bufio.ErrBufferFull {
			long = append(long, fragment...)
			continue
		}
		if err != nil && err != io.EOF {
			return err
		}
		raw := fragment
		if len(long) > 0 {
			long = append(long, fragment...)
			raw = long
		}
		if len(raw) == 0 {
			return ErrPathChanged
		}
		if err == io.EOF && start+int64(len(raw)) != end {
			return ErrPathChanged
		}
		if err := visit(raw, messagePosition{start, len(raw), line}); err != nil {
			return err
		}
		start += int64(len(raw))
		line++
		long = long[:0]
	}
	return ctx.Err()
}

func parseMessageRecord(raw []byte, pos messagePosition) (messageRecord, bool, error) {
	return parseProjectionRecord(raw, pos, nil)
}

func parseProjectionRecord(raw []byte, pos messagePosition, display *displayRecord) (messageRecord, bool, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return messageRecord{}, false, nil
	}
	var record messageRecord
	var message, data []byte
	var deprecatedIDs []string
	var loop string
	var fields map[string]json.RawMessage
	legacy := raw[0] != '{' || !json.Valid(raw)
	if !legacy {
		var duplicate bool
		fields, duplicate = objectFieldViews(raw)
		legacy = duplicate || hasFieldAlias(fields, "log_seq", "id", "parent_id", "kind", "target_id",
			"loop_name", "input_run_id", "run_id", "activate_branch", "model_recovery_from", "message", "data")
	}
	if legacy {
		// Keep the exceptional legacy parser as the authority for malformed lines
		// and non-finite values. Its copies are released before scanning again.
		entry, ok, err := decodeHistoryLine(raw, pos.line)
		if !ok || err != nil {
			return record, ok, err
		}
		record.id, record.parent, record.kind, record.target = entry.ID, entry.ParentID, entry.Kind, entry.TargetID
		loop = entry.LoopName
		record.inactive = entry.ActivateBranch != nil && !*entry.ActivateBranch
		message, data = entry.Message, entry.Extra["data"]
		deprecatedIDs = entry.EntryIDs
		_ = json.Unmarshal(entry.Extra["input_run_id"], &record.inputRun)
		_ = json.Unmarshal(entry.Extra["run_id"], &record.run)
		var previous string
		_ = json.Unmarshal(entry.Extra["model_recovery_from"], &previous)
		record.recovery = record.kind == "run_start" && previous != ""
	} else {
		if err := validateStoredLogSeq(fields["log_seq"]); err != nil {
			return record, false, fmt.Errorf("history line %d: %w", pos.line+1, err)
		}
		_ = json.Unmarshal(fields["id"], &record.id)
		_ = json.Unmarshal(fields["parent_id"], &record.parent)
		_ = json.Unmarshal(fields["kind"], &record.kind)
		_ = json.Unmarshal(fields["target_id"], &record.target)
		_ = json.Unmarshal(fields["loop_name"], &loop)
		_ = json.Unmarshal(fields["input_run_id"], &record.inputRun)
		_ = json.Unmarshal(fields["run_id"], &record.run)
		var active *bool
		if json.Unmarshal(fields["activate_branch"], &active) == nil && active != nil {
			record.inactive = !*active
		}
		var previous string
		_ = json.Unmarshal(fields["model_recovery_from"], &previous)
		record.recovery = record.kind == "run_start" && previous != ""
		message, data = fields["message"], fields["data"]
		if record.kind == "mark_deprecated" || record.kind == "restore_deprecated" {
			_ = json.Unmarshal(fields["entry_ids"], &deprecatedIDs)
		}
	}
	record.childLoop = loop != "" && loop != "root"
	record.rootPlan = record.kind == "plan_update" && !record.childLoop
	record.messagePosition = pos
	// Inspect only the small reference fields on ordinary records. The old
	// typed filter remains authoritative for duplicate keys and case aliases.
	messageFields, duplicate := objectFieldViews(bytes.TrimSpace(message))
	_ = json.Unmarshal(messageFields["role"], &record.role)
	if record.id != "" && record.kind != "rewind_marker" && displayHistoryRecord(record.kind, record.id) {
		record.totalTokens = positiveHistoryUsage(messageFields["_usage"])
	}
	record.deprecatedIDs = deprecatedIDs
	if !legacy || json.Valid(message) {
		record.tools = messageToolReferences(message, messageFields, duplicate)
	}
	var event struct {
		ToolCallID string `json:"tool_call_id"`
	}
	if len(data) > 0 && json.Unmarshal(data, &event) == nil {
		record.dataTool = event.ToolCallID
	}
	if display != nil {
		*display = inspectDisplayRecord(fields, messageFields, duplicate, legacy, record)
	}
	return record, true, nil
}

func messageToolReferences(message []byte, fields map[string]json.RawMessage, useLegacy bool) []string {
	var refs struct {
		ToolCallID string `json:"tool_call_id"`
		ToolCalls  []struct {
			ID string `json:"id"`
		} `json:"tool_calls"`
	}
	for field := range fields {
		if field != "tool_call_id" && strings.EqualFold(field, "tool_call_id") ||
			field != "tool_calls" && strings.EqualFold(field, "tool_calls") {
			useLegacy = true
			break
		}
	}
	if useLegacy {
		if json.Unmarshal(message, &refs) != nil {
			return nil
		}
	} else {
		if raw := fields["tool_call_id"]; len(raw) > 0 && json.Unmarshal(raw, &refs.ToolCallID) != nil {
			return nil
		}
		if raw := fields["tool_calls"]; len(raw) > 0 && json.Unmarshal(raw, &refs.ToolCalls) != nil {
			return nil
		}
	}
	var ids []string
	if refs.ToolCallID != "" {
		ids = append(ids, refs.ToolCallID)
	}
	for _, call := range refs.ToolCalls {
		if call.ID != "" {
			ids = append(ids, call.ID)
		}
	}
	return ids
}

func buildMessageIndex(ctx context.Context, f *os.File, version messageVersion) (*messageIndex, error) {
	index := &messageIndex{}
	err := scanJournalLines(ctx, f, index.offset, version.size, index.line, func(raw []byte, pos messagePosition) error {
		committed := raw[len(raw)-1] == '\n'
		if !utf8.Valid(raw) {
			if !committed {
				return nil
			}
			return errors.New("session history is not valid UTF-8")
		}
		if committed {
			index.offset, index.line = pos.offset+int64(pos.length), pos.line+1
		}
		record, ok, err := parseMessageRecord(raw, pos)
		if ok {
			index.records = append(index.records, record)
		}
		if !committed {
			index.liveErr = err
			return nil
		}
		return err
	})
	if err == nil {
		err = index.indexActivePlan(ctx)
	}
	if err == nil && index.liveErr == nil {
		index.liveErr = index.finish(ctx)
		err = ctx.Err()
	}
	return index, err
}

// indexActivePlan uses only newline-terminated records, as does ReadRootMetadataAt.
func (index *messageIndex) indexActivePlan(ctx context.Context) error {
	byID := make(map[string]int, len(index.records))
	for i, r := range index.records {
		if err := ctx.Err(); err != nil {
			return err
		}
		if r.offset >= index.offset {
			break
		}
		if r.id != "" {
			byID[r.id] = i
		}
		index.activeBranch = historyBranchTip(index.activeBranch, r.kind, r.id, r.target, r.inactive)
	}
	// The old projection stops at a missing parent or a cycle.
	for id, steps := index.activeBranch, 0; id != "" && steps < len(byID); steps++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		i, ok := byID[id]
		if !ok {
			break
		}
		r := index.records[i]
		if r.rootPlan {
			index.latestPlan = r.messagePosition
			break
		}
		id = r.parent
	}
	return nil
}

func ReadSessionActivePlanAt(ctx context.Context, workspace, id string) (string, *Entry, error) {
	if err := validateHistorySessionID(id); err != nil {
		return "", nil, err
	}
	for attempt := 0; ; attempt++ {
		var tip string
		var plan *Entry
		err := withMessageJournal(ctx, workspace, id, func(f *os.File, _ historyOpenFunc, version messageVersion) error {
			index, err := loadMessageIndex(ctx, workspace, id, filepath.Join(workspace, id), version)
			if err != nil {
				return err
			}
			tip = index.activeBranch
			pos := index.latestPlan
			if pos.length == 0 {
				return nil
			}
			raw := make([]byte, pos.length)
			if _, err := io.ReadFull(historyContextReader{ctx, io.NewSectionReader(f, pos.offset, int64(pos.length))}, raw); err != nil {
				if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
					return ErrPathChanged
				}
				return err
			}
			current, err := messageJournalVersion(f)
			if err != nil {
				return err
			}
			if !versionIncludes(current, version) {
				return ErrPathChanged
			}
			entry, ok, err := decodeMessageEntry(raw, pos)
			if err != nil {
				return err
			}
			if !ok || !utf8.Valid(raw) || entry.Kind != "plan_update" || (entry.LoopName != "" && entry.LoopName != "root") {
				return ErrPathChanged
			}
			plan = &entry
			return nil
		})
		if ctx.Err() != nil {
			return "", nil, ctx.Err()
		}
		if err != nil && (!errors.Is(err, ErrPathChanged) || attempt == 2) {
			return "", nil, err
		}
		if err == nil {
			return tip, plan, nil
		}
	}
}

// finish derives search postings in response order. The durable prefix keeps
// its offsets after an append even when the active tip moves to another branch.
func (index *messageIndex) finish(ctx context.Context) error {
	byID := make(map[string]int, len(index.records))
	var tip string
	for i, record := range index.records {
		if err := ctx.Err(); err != nil {
			return err
		}
		if IsDetachedAnnotation(record.kind) {
			index.annotations = append(index.annotations, i)
			continue
		}
		if record.id != "" {
			byID[record.id] = i
		}
		tip = messageIndexTip(tip, record)
	}
	index.rank = make(map[int]int)
	for tip != "" {
		if err := ctx.Err(); err != nil {
			return err
		}
		i, ok := byID[tip]
		if !ok {
			break
		}
		if _, seen := index.rank[i]; seen {
			return errors.New("history contains a parent cycle")
		}
		index.rank[i] = 0
		index.nodes = append(index.nodes, i)
		tip = index.records[i].parent
	}
	slices.Reverse(index.nodes)
	index.byRun = make(map[string][]int)
	index.byTool = make(map[string][]int)
	index.answers = make(map[string][]int)
	for i, r := range index.records {
		if err := ctx.Err(); err != nil {
			return err
		}
		if r.recovery {
			index.recoveries = append(index.recoveries, i)
		}
		if r.kind == "run_end" && r.run != "" {
			index.runEnds = append(index.runEnds, i)
		}
	}
	for _, group := range [][]int{index.nodes, index.annotations} {
		for _, i := range group {
			if err := ctx.Err(); err != nil {
				return err
			}
			r := index.records[i]
			if r.inputRun != "" {
				index.byRun[r.inputRun] = append(index.byRun[r.inputRun], i)
			}
			if r.run != "" && r.run != r.inputRun {
				index.byRun[r.run] = append(index.byRun[r.run], i)
			}
			if r.dataTool != "" {
				index.byTool[r.dataTool] = append(index.byTool[r.dataTool], i)
			}
			if !IsDetachedAnnotation(r.kind) {
				for _, tool := range r.tools {
					if tool != r.dataTool {
						index.byTool[tool] = append(index.byTool[tool], i)
					}
				}
			}
		}
	}
	for order, i := range index.nodes {
		index.rank[i] = order
		r := index.records[i]
		if r.kind == "ask_user_answer" || r.kind == "message" && r.role == "user" {
			index.inputs = append(index.inputs, i)
		}
		if r.kind == "ask_user_answer" && r.run != "" {
			index.answers[r.run] = append(index.answers[r.run], i)
		}
	}
	return nil
}

func decodeMessageEntry(raw []byte, pos messagePosition) (Entry, bool, error) {
	entry, ok, err := decodeHistoryLine(raw, pos.line)
	if ok && entry.LogSeq == 0 {
		entry.LogSeq = uint64(pos.line + 1)
		entry.syntheticLogSeq = true
	}
	return entry, ok, err
}

// ReadMessageHistory shares index builds and full responses for the same
// version. Results are released after the in-flight wave.
func ReadMessageHistory(ctx context.Context, workspace, id string, q MessageHistoryQuery, owner bool, encode func(Entry, bool) ([]byte, error)) (response [][]byte, err error) {
	if err = validateHistorySessionID(id); err != nil {
		return nil, err
	}
	for attempt := 0; ; attempt++ {
		response, err = readMessageHistoryVersion(ctx, workspace, id, q, owner, encode)
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !errors.Is(err, ErrPathChanged) || attempt == 2 {
			return response, err
		}
	}
}

func readMessageHistoryVersion(ctx context.Context, workspace, id string, q MessageHistoryQuery, owner bool, encode func(Entry, bool) ([]byte, error)) (response [][]byte, err error) {
	path := filepath.Join(workspace, id)
	err = withMessageJournal(ctx, workspace, id, func(f *os.File, open historyOpenFunc, version messageVersion) error {
		index, err := loadMessageIndex(ctx, workspace, id, path, version)
		if err != nil {
			return err
		}
		if index.liveErr != nil {
			return index.liveErr
		}
		if q != (MessageHistoryQuery{}) {
			response, err = index.read(ctx, f, open, q, encode)
			return err
		}
		key := messageFlightKey{path: path, version: version, full: true, owner: owner}
		flight, err := joinMessageFlight(ctx, key, func(shared context.Context, flight *messageFlight) {
			flight.err = withMessageJournal(shared, workspace, id, func(file *os.File, open historyOpenFunc, current messageVersion) error {
				if !versionIncludes(current, version) {
					return ErrPathChanged
				}
				result, err := index.read(shared, file, open, q, encode)
				flight.response = result
				return err
			})
		})
		if err != nil {
			return err
		}
		if flight.response == nil {
			return ErrPathChanged
		}
		response = flight.response
		return nil
	})
	return response, err
}

func loadMessageIndex(ctx context.Context, workspace, id, path string, version messageVersion) (*messageIndex, error) {
	flight, err := joinMessageFlight(ctx, messageFlightKey{path: path, version: version}, func(shared context.Context, flight *messageFlight) {
		flight.err = withMessageJournal(shared, workspace, id, func(file *os.File, _ historyOpenFunc, current messageVersion) error {
			if !versionIncludes(current, version) {
				return ErrPathChanged
			}
			index, scanErr := buildMessageIndex(shared, file, version)
			current, err := messageJournalVersion(file)
			if err != nil {
				return err
			}
			if !versionIncludes(current, version) {
				return ErrPathChanged
			}
			flight.index = index
			return scanErr
		})
	})
	if err != nil {
		return nil, err
	}
	if flight.index == nil {
		return nil, ErrPathChanged
	}
	return flight.index, nil
}

func (index *messageIndex) read(ctx context.Context, f *os.File, open historyOpenFunc, q MessageHistoryQuery, encode func(Entry, bool) ([]byte, error)) ([][]byte, error) {
	nodes, annotations, recovery, err := index.selectRecords(ctx, q)
	if err != nil {
		return nil, err
	}
	return index.readSelected(ctx, f, open, nodes, annotations, recovery, encode)
}

func (index *messageIndex) readSelected(ctx context.Context, f *os.File, open historyOpenFunc, nodes, annotations, recovery []int, encode func(Entry, bool) ([]byte, error)) ([][]byte, error) {
	result := make([][]byte, 0, len(nodes)+len(annotations)+len(recovery))
	var buffer []byte
	for group, records := range [][]int{nodes, recovery, annotations} {
		for _, i := range records {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			pos := index.records[i].messagePosition
			if cap(buffer) < pos.length {
				buffer = make([]byte, pos.length)
			}
			buffer = buffer[:pos.length]
			if _, err := io.ReadFull(historyContextReader{ctx, io.NewSectionReader(f, pos.offset, int64(pos.length))}, buffer); err != nil {
				if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
					err = ErrPathChanged
				}
				return nil, err
			}
			line, ok, err := decodeMessageEntry(buffer, pos)
			if err != nil {
				return nil, err
			}
			if !ok || !utf8.Valid(buffer) {
				return nil, ErrPathChanged
			}
			if group != 2 {
				entries := [1]Entry{line}
				if err := materializeExternalEntriesWithContext(ctx, open, entries[:]); err != nil {
					return nil, err
				}
				line = entries[0]
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			data, err := encode(line, group == 1)
			if err != nil {
				return nil, err
			}
			result = append(result, data)
		}
	}
	return result, ctx.Err()
}

func (index *messageIndex) selectRecords(ctx context.Context, q MessageHistoryQuery) (nodes, annotations, recovery []int, err error) {
	if q == (MessageHistoryQuery{}) {
		return index.nodes, index.annotations, nil, nil
	}
	matchesRun := func(r messageRecord) bool { return q.RunID == "" || q.RunID == r.run || q.RunID == r.inputRun }
	candidates := index.byRun[q.RunID]
	if q.Inputs {
		candidates = index.inputs
	}
	if q.ToolCallID != "" {
		candidates = slices.Clone(index.byTool[q.ToolCallID])
		matchedRuns := make(map[string]bool)
		for _, i := range candidates {
			if err := ctx.Err(); err != nil {
				return nil, nil, nil, err
			}
			r := index.records[i]
			if _, active := index.rank[i]; active && matchesRun(r) && r.inputRun != "" && slices.Contains(r.tools, q.ToolCallID) {
				matchedRuns[r.inputRun] = true
			}
		}
		for run := range matchedRuns {
			candidates = append(candidates, index.answers[run]...)
		}
	}
	seen := make(map[int]bool, len(candidates))
	for _, i := range candidates {
		if err := ctx.Err(); err != nil {
			return nil, nil, nil, err
		}
		if seen[i] || !matchesRun(index.records[i]) {
			continue
		}
		seen[i] = true
		if _, active := index.rank[i]; active {
			nodes = append(nodes, i)
		} else if IsDetachedAnnotation(index.records[i].kind) {
			annotations = append(annotations, i)
		}
	}
	slices.SortFunc(nodes, func(a, b int) int { return index.rank[a] - index.rank[b] })
	slices.Sort(annotations)
	if q.ToolCallID == "" {
		for _, i := range index.recoveries {
			if err := ctx.Err(); err != nil {
				return nil, nil, nil, err
			}
			if q.Inputs || q.RunID == index.records[i].run {
				recovery = append(recovery, i)
			}
		}
	}
	return nodes, annotations, recovery, ctx.Err()
}
