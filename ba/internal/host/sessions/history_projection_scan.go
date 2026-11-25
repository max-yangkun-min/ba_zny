package sessions

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"os"
	"slices"
	"strconv"
	"unicode/utf8"
)

type historyProjectionState struct {
	historyProjectionSnapshot
	updatedAt, strictError, messageError string
	stateRevision                        int64
	evidenceJSON                         sql.NullString
	partialTail                          int
	tip, messageTip, planID              string
	plan                                 messagePosition
	planJSON                             sql.NullString
	lastSeq, epoch, boundary             string
}

type historyProjectionRef struct {
	messagePosition
	kind, key, run, inputRun           string
	group, order, answer, linksAnswers int
}

type historyProjectionUpdate struct {
	state    historyProjectionState
	delta    bool
	evidence map[string]RequestEvidence
	refs     []historyProjectionRef
}

var errProjectionRebuild = errors.New("history projection requires a rebuild")

func scanHistoryProjection(ctx context.Context, f *os.File, id string, version messageVersion, prior historyProjectionState, prefix *historyPrefix) (*historyProjectionUpdate, error) {
	delta := prefix != nil
	if prefix == nil {
		prefix = &historyPrefix{}
	}
	update := &historyProjectionUpdate{delta: delta}
	state := &update.state
	index := &messageIndex{}
	evidence := requestEvidenceIndex{requests: make(map[string]RequestEvidence)}
	state.lastSeq, state.epoch, state.boundary = "0", "0", "0"
	if delta {
		*state = prior
		index.offset, index.line = prior.offset, prior.line
		evidence.readRecord = prior.line != 0
		evidence.lastSeq, _ = strconv.ParseUint(prior.lastSeq, 10, 64)
		evidence.epoch, _ = strconv.ParseUint(prior.epoch, 10, 64)
		evidence.boundary, _ = strconv.ParseUint(prior.boundary, 10, 64)
	}
	state.parseVersion, state.version = historyProjectionParseVersion, version
	messageTip := state.messageTip
	state.partialTail = 0
	var display []displayRecord
	err := scanJournalLines(ctx, f, index.offset, version.size, index.line, func(raw []byte, pos messagePosition) error {
		if raw[len(raw)-1] != '\n' {
			state.partialTail = 1
			return nil
		}
		index.offset, index.line = pos.offset+int64(pos.length), pos.line+1
		if state.strictError == "" {
			switch {
			case !utf8.Valid(raw):
				state.strictError = "request history is incomplete"
			default:
				if err := evidence.addRecord(raw, id); err != nil {
					state.strictError = err.Error()
				} else {
					state.offset, state.line = index.offset, index.line
					prefix.append(raw)
				}
			}
		}
		if state.messageError != "" {
			return nil
		}
		if !utf8.Valid(raw) {
			state.messageError = "session history is not valid UTF-8"
			return nil
		}
		var displayMeta displayRecord
		record, ok, err := parseProjectionRecord(raw, pos, &displayMeta)
		if err != nil {
			state.messageError = err.Error()
			return nil
		}
		if !ok {
			return nil
		}
		nextTip := messageIndexTip(messageTip, record)
		nextPlanTip := historyBranchTip(state.tip, record.kind, record.id, record.target, record.inactive)
		if delta && (record.kind == "rewind_marker" || record.kind == "truncate" ||
			record.kind == "mark_deprecated" || record.kind == "restore_deprecated" || record.inactive ||
			record.id != "" && !IsDetachedAnnotation(record.kind) && record.kind != "session_header" &&
				(record.id == messageTip || record.parent != messageTip) ||
			nextPlanTip != state.tip && record.parent != state.tip) {
			return errProjectionRebuild
		}
		messageTip, state.tip = nextTip, nextPlanTip
		index.records = append(index.records, record)
		display = append(display, displayMeta)
		return nil
	})
	if err != nil {
		return nil, err
	}
	state.messageTip = messageTip
	if version.size == 0 {
		state.strictError = "request history is incomplete"
	} else if state.strictError == "" && !evidence.readRecord && state.partialTail == 0 {
		state.strictError = "request history has no records"
	}
	state.lastSeq = strconv.FormatUint(evidence.lastSeq, 10)
	state.epoch = strconv.FormatUint(evidence.epoch, 10)
	state.boundary = strconv.FormatUint(evidence.boundary, 10)
	update.evidence = evidence.requests
	if state.messageError == "" {
		if err := index.indexActivePlan(ctx); err != nil {
			return nil, err
		}
		if pos := index.latestPlan; pos.length != 0 {
			state.plan = pos
			raw, err := readProjectionRecord(ctx, f, pos)
			if err != nil {
				return nil, err
			}
			entry, ok, err := decodeMessageEntry(raw, pos)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, ErrPathChanged
			}
			state.planID = entry.ID
			state.planJSON = sql.NullString{}
			if pos.length <= 64<<10 {
				state.planJSON = sql.NullString{String: string(raw), Valid: true}
			}
		}
		if err := index.finish(ctx); err != nil {
			state.messageError = err.Error()
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		update.refs = append(projectionRefs(index, delta), historyPageRefs(index)...)
		update.refs = append(update.refs, displayHistoryRefs(index, display)...)
	}
	state.head, state.tail = prefix.fingerprints()
	return update, nil
}

func messageIndexTip(tip string, r messageRecord) string {
	if IsDetachedAnnotation(r.kind) {
		return tip
	}
	if r.kind == "rewind_marker" {
		return r.target
	}
	if r.kind != "session_header" && r.id != "" && !r.inactive {
		return r.id
	}
	return tip
}

func projectionRefs(index *messageIndex, delta bool) []historyProjectionRef {
	var refs []historyProjectionRef
	for _, i := range index.runEnds {
		r := index.records[i]
		refs = append(refs, historyProjectionRef{
			messagePosition: r.messagePosition, kind: "run_end", key: r.run, run: r.run, group: 3, order: r.line,
		})
	}
	hasBridgeFallback := false
	for group, records := range [][]int{index.nodes, index.recoveries, index.annotations} {
		for order, i := range records {
			r := index.records[i]
			if group != 0 || delta {
				order = r.line
			}
			ref := historyProjectionRef{messagePosition: r.messagePosition, group: group, order: order, run: r.run, inputRun: r.inputRun}
			add := func(kind, key string, links bool) {
				row := ref
				row.kind, row.key = kind, key
				if links {
					row.linksAnswers = 1
				}
				refs = append(refs, row)
			}
			if group == 1 {
				add("input", "", false)
				if r.run != "" {
					add("run", r.run, false)
				}
				continue
			}
			if group == 0 && r.kind == "ask_user_answer" {
				ref.answer = 1
			}
			if group == 0 && (ref.answer == 1 || r.kind == "message" && r.role == "user") {
				add("input", "", false)
			}
			if r.run != "" {
				add("run", r.run, false)
			}
			if r.inputRun != "" && r.inputRun != r.run {
				add("run", r.inputRun, false)
			}
			if r.dataTool != "" {
				add("tool", r.dataTool, group == 0 && slices.Contains(r.tools, r.dataTool))
			}
			if group == 0 {
				if r.kind == "tool_bridge" {
					add("tool_bridge", "", false)
				}
				if r.childLoop && !hasBridgeFallback {
					add("tool_bridge_fallback", "", false)
					hasBridgeFallback = true
				}
				for i, tool := range r.tools {
					if tool != r.dataTool && slices.Index(r.tools, tool) == i {
						add("tool", tool, true)
					}
				}
			}
		}
	}
	return refs
}

func readProjectionRecord(ctx context.Context, f *os.File, pos messagePosition) ([]byte, error) {
	raw := make([]byte, pos.length)
	_, err := io.ReadFull(historyContextReader{ctx, io.NewSectionReader(f, pos.offset, int64(pos.length))}, raw)
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, ErrPathChanged
	}
	return raw, err
}
