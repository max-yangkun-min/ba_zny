package runner

import (
	"context"
	"errors"
	"sort"
	"strings"
)

// PendingCommandSessions returns candidates, not proof of ownership. The
// caller must still acquire the session lock and drain the stream under it.
// Empty streams remain after XDEL, so do not open their history files.
func (r Redis) PendingCommandSessions(ctx context.Context) ([]string, error) {
	if r.Client == nil {
		return nil, errors.New("history command queue is required")
	}
	seen := map[string]bool{}
	var cursor uint64
	for {
		keys, next, err := r.Client.Scan(ctx, cursor, "sess:{*}:cmd", 100).Result()
		if err != nil {
			return nil, err
		}
		for _, key := range keys {
			count, err := r.Client.XLen(ctx, key).Result()
			if err != nil {
				return nil, err
			}
			if count > 0 {
				sid := strings.TrimSuffix(strings.TrimPrefix(key, "sess:{"), "}:cmd")
				if sid != "" {
					seen[sid] = true
				}
			}
		}
		cursor = next
		if cursor == 0 {
			break
		}
	}
	ids := make([]string, 0, len(seen))
	for sid := range seen {
		ids = append(ids, sid)
	}
	sort.Strings(ids)
	return ids, nil
}
