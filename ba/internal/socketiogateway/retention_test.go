package socketiogateway

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func TestRelayRetentionBoundsMixedMessagesAndDetectsGaps(t *testing.T) {
	mini := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mini.Addr()})
	t.Cleanup(func() { client.Close() })
	ctx := context.Background()
	keys := []string{prefix + "out", prefix + "tail", prefix + "out:retention"}
	budget, limit := 2048, 8
	appendRecord := func(size int) string {
		t.Helper()
		raw, _ := json.Marshal(record{Op: "emit", Event: "fixture", Args: encode([]any{strings.Repeat("x", size)})})
		id, err := appendBusinessRecord.Run(ctx, client, keys, budget, limit, 60, string(raw)).Text()
		if err != nil {
			t.Fatal(err)
		}
		latest, err := client.XRevRangeN(ctx, keys[0], "+", "-", 1).Result()
		if err != nil || len(latest) != 1 || latest[0].Values["record"] != string(raw) {
			t.Fatalf("message was lost or truncated: %v %v", latest, err)
		}
		return id
	}
	first := appendRecord(10)
	for _, size := range []int{3000, 10, 10, 900, 10, 900, 10, 10, 10, 10, 10, 10, 10, 10} {
		appendRecord(size)
		rows, err := client.XRange(ctx, keys[0], "-", "+").Result()
		if err != nil {
			t.Fatal(err)
		}
		total, largest := 0, 0
		for _, row := range rows {
			n := len(row.Values["record"].(string)) + 256
			total += n
			if n > largest {
				largest = n
			}
		}
		if total > budget+largest || len(rows) > limit || client.ZCard(ctx, keys[2]).Val() != int64(len(rows)) {
			t.Fatalf("unbounded relay: bytes=%d largest=%d records=%d", total, largest, len(rows))
		}
	}
	data, err := snapshot.Run(ctx, client, keys[:2], first).Slice()
	if err != nil {
		t.Fatal(err)
	}
	rows, tail, err := parseSnapshot(data)
	if err != nil || continuous(rows, first, tail) {
		t.Fatalf("lagging viewer did not detect eviction: %v", err)
	}
	appendRecord(10)
	data, err = snapshot.Run(ctx, client, keys[:2], tail).Slice()
	if err != nil {
		t.Fatal(err)
	}
	rows, next, err := parseSnapshot(data)
	if err != nil || !continuous(rows, tail, next) {
		t.Fatalf("caught-up viewer lost continuity: %v", err)
	}
	// Exercise the record limit independently of the byte limit.
	budget, limit = 1<<20, 3
	for range 12 {
		appendRecord(10)
	}
	if client.XLen(ctx, keys[0]).Val() != 3 || client.ZCard(ctx, keys[2]).Val() != 3 {
		t.Fatal("small records bypassed the record bound or leaked accounting")
	}
}

func TestRelayReplacesUnaccountedCacheAndExpiresWithoutResettingTail(t *testing.T) {
	mini := miniredis.RunT(t)
	now := time.Now()
	mini.SetTime(now)
	client := redis.NewClient(&redis.Options{Addr: mini.Addr()})
	t.Cleanup(func() { client.Close() })
	ctx := context.Background()
	keys := []string{prefix + "out", prefix + "tail", prefix + "out:retention"}
	old, err := client.XAdd(ctx, &redis.XAddArgs{Stream: keys[0], Values: map[string]any{"prev": "0-0", "record": "old-cache"}}).Result()
	if err != nil {
		t.Fatal(err)
	}
	client.Set(ctx, keys[1], old, 0)
	appendRecord := func() string {
		t.Helper()
		id, err := appendBusinessRecord.Run(ctx, client, keys, relayMaxBytes, relayMaxRecords, relayIdleSeconds, `{"op":"barrier"}`).Text()
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	last := appendRecord()
	rows := client.XRange(ctx, keys[0], "-", "+").Val()
	if len(rows) != 1 || rows[0].ID != last || rows[0].Values["prev"] != old {
		t.Fatal("old cache survived or independent tail was reset")
	}
	mini.FastForward(61 * time.Second)
	mini.SetTime(now.Add(61 * time.Second))
	if client.Exists(ctx, keys[0], keys[2]).Val() != 0 || client.Get(ctx, keys[1]).Val() != last {
		t.Fatal("idle cache retained memory or discarded the continuity marker")
	}
	appendRecord()
	rows = client.XRange(ctx, keys[0], "-", "+").Val()
	if len(rows) != 1 || rows[0].Values["prev"] != last {
		t.Fatal("idle expiration broke a caught-up viewer")
	}
}

func TestPythonAndGoRelayRetentionScriptsMatch(t *testing.T) {
	source, err := os.ReadFile("../../../server/src/blade_agent/server/socketio_bridge.py")
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`(?s)_APPEND = """(.*?)"""`).FindSubmatch(source)
	if len(match) != 2 || redis.NewScript(string(match[1])).Hash() != appendBusinessRecord.Hash() {
		t.Fatal("Python and Go must use the same retention and continuity rules")
	}
}
