package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"path/filepath"
)

func positiveHistoryUsage(usage []byte) string {
	if len(usage) == 0 {
		return ""
	}
	fields, _ := objectFieldViews(bytes.TrimSpace(usage))
	total := bytes.TrimSpace(fields["total_tokens"])
	if len(total) == 0 || total[0] < '0' || total[0] > '9' {
		return ""
	}
	if number, ok := new(big.Rat).SetString(string(total)); ok && number.Sign() > 0 {
		return string(total)
	}
	return ""
}

// Retain offsets for active nodes and the preceding usage totals needed to
// reproduce the full history's token_diff, which is calculated in log order.
func historyPageRefs(index *messageIndex) []historyProjectionRef {
	deprecated := make(map[string]bool)
	var refs []historyProjectionRef
	for _, record := range index.records {
		for _, id := range record.deprecatedIDs {
			deprecated[id] = record.kind == "mark_deprecated"
		}
		if record.totalTokens != "" {
			refs = append(refs, historyProjectionRef{
				messagePosition: record.messagePosition, kind: "history_usage",
				run: record.totalTokens, order: record.line,
			})
		}
	}
	for i, record := range index.records {
		if _, active := index.rank[i]; !active || record.id == "" || deprecated[record.id] || record.kind == "context" {
			continue
		}
		switch record.role {
		case "user", "assistant", "tool":
			refs = append(refs, historyProjectionRef{
				messagePosition: record.messagePosition, kind: "history_node", order: record.line,
			})
		}
	}
	return refs
}

type historyPageRef struct {
	messagePosition
	previousTokens string
}

// ReadHistoryPage returns active display nodes in journal order. A warm
// projection only reads the file offsets that belong to this page.
func (p *HistoryProjection) ReadHistoryPage(ctx context.Context, workspace, id string, offset, limit int, encode func(Entry, json.Number) ([]byte, error)) ([][]byte, int, error) {
	var out [][]byte
	var total int
	err := p.withSnapshot(ctx, workspace, id, nil, true, func(f *os.File, open historyOpenFunc, state historyProjectionState) error {
		if state.partialTail != 0 || state.messageError != "" {
			return errProjectionUnavailable
		}
		const filter = " FROM session_history_query_refs WHERE session_id=$1 AND ref_kind='history_node' AND ref_key=''"
		if err := p.db.QueryRowContext(ctx, "SELECT COUNT(*)"+filter, id).Scan(&total); err != nil {
			return projectionDBError(id, err)
		}
		rows, err := p.db.QueryContext(ctx, `SELECT page.line_seq,page.byte_offset,page.byte_len,
COALESCE((SELECT usage.run_id FROM session_history_query_refs usage
WHERE usage.session_id=page.session_id AND usage.ref_kind='history_usage' AND usage.ref_key=''
AND usage.line_seq<page.line_seq ORDER BY usage.line_seq DESC LIMIT 1), '')
FROM (SELECT session_id,line_seq,byte_offset,byte_len`+filter+` ORDER BY line_seq LIMIT $2 OFFSET $3) page ORDER BY page.line_seq`, id, limit, offset)
		if err != nil {
			return projectionDBError(id, err)
		}
		defer rows.Close()
		var refs []historyPageRef
		for rows.Next() {
			var ref historyPageRef
			if err := rows.Scan(&ref.line, &ref.offset, &ref.length, &ref.previousTokens); err != nil {
				return projectionDBError(id, err)
			}
			refs = append(refs, ref)
		}
		if err := rows.Err(); err != nil {
			return projectionDBError(id, err)
		}
		out, err = readHistoryPageRefs(ctx, f, open, refs, encode)
		return err
	})
	if errors.Is(err, errProjectionUnavailable) {
		return readHistoryPageFromJournal(ctx, workspace, id, offset, limit, encode)
	}
	return out, total, err
}

func readHistoryPageFromJournal(ctx context.Context, workspace, id string, offset, limit int, encode func(Entry, json.Number) ([]byte, error)) (out [][]byte, total int, err error) {
	if err := validateHistorySessionID(id); err != nil {
		return nil, 0, err
	}
	for attempt := 0; attempt < 3; attempt++ {
		out, total = nil, 0
		err = withMessageJournal(ctx, workspace, id, func(f *os.File, open historyOpenFunc, version messageVersion) error {
			index, err := loadMessageIndex(ctx, workspace, id, filepath.Join(workspace, id), version)
			if err != nil {
				return err
			}
			if index.liveErr != nil {
				return index.liveErr
			}
			all := historyPageRefs(index)
			// Usage refs precede node refs, and each group is in log order.
			usage, nodes := 0, 0
			for nodes < len(all) && all[nodes].kind == "history_usage" {
				nodes++
			}
			total = len(all) - nodes
			var refs []historyPageRef
			start := min(offset, total)
			for _, node := range all[nodes+start : nodes+min(total, start+limit)] {
				for usage < nodes && all[usage].line < node.line {
					usage++
				}
				ref := historyPageRef{messagePosition: node.messagePosition}
				if usage > 0 {
					ref.previousTokens = all[usage-1].run
				}
				refs = append(refs, ref)
			}
			out, err = readHistoryPageRefs(ctx, f, open, refs, encode)
			if err != nil {
				return err
			}
			return checkHistorySnapshot(ctx, workspace, id, version)
		})
		if !errors.Is(err, ErrPathChanged) {
			break
		}
	}
	return out, total, err
}

func readHistoryPageRefs(ctx context.Context, f *os.File, open historyOpenFunc, refs []historyPageRef, encode func(Entry, json.Number) ([]byte, error)) ([][]byte, error) {
	index := &messageIndex{}
	for i, ref := range refs {
		index.records = append(index.records, messageRecord{messagePosition: ref.messagePosition})
		index.nodes = append(index.nodes, i)
	}
	i := 0
	return index.readSelected(ctx, f, open, index.nodes, nil, nil, func(entry Entry, _ bool) ([]byte, error) {
		previous := json.Number(refs[i].previousTokens)
		i++
		return encode(entry, previous)
	})
}
