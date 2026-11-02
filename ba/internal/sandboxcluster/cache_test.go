package sandboxcluster

import (
	"testing"
	"time"
)

func TestPlacementCacheBoundsHistoryAndRetainsExpiredBindings(t *testing.T) {
	cache := newRouteCache(2)
	now := time.Now()
	cache.put("a", Route{NodeID: "a", Generation: 1}, now)
	cache.put("b", Route{NodeID: "b", Generation: 1}, now)
	cache.put("c", Route{NodeID: "c", Generation: 1}, now)
	if _, ok := cache.get("a", now); ok {
		t.Fatal("one-time user's route retained beyond capacity")
	}
	if route, ok := cache.get("b", now); !ok || route.NodeID != "b" {
		t.Fatal("unrelated user route changed")
	}
	if len(cache.values) != 2 || cache.order.Len() != 2 {
		t.Fatal("unbounded cache bookkeeping")
	}
	cache.get("never-seen", now.Add(3*time.Second))
	if _, fresh := cache.get("b", now.Add(3*time.Second)); fresh {
		t.Fatal("retained binding incorrectly treated as fresh")
	}
	if retained, ok := cache.retained("b"); !ok || retained.NodeID != "b" {
		t.Fatal("freshness expiry erased a retained binding")
	}
	if len(cache.values) != 2 || cache.order.Len() != 2 {
		t.Fatal("retained bindings exceeded capacity")
	}
}

func TestLatePlacementReplyCannotReplaceNewerGeneration(t *testing.T) {
	cache := newRouteCache(2)
	now := time.Now()
	latest := Route{NodeID: "b", Generation: 2, ServiceToken: "new-node-credential"}
	cache.put("owner", latest, now)
	if actual := cache.put("owner", Route{NodeID: "a", Generation: 1}, now.Add(time.Millisecond)); actual != latest {
		t.Fatal("older concurrent reply replaced current binding")
	}
	for i := 0; i < 20; i++ {
		cache.put("other", Route{NodeID: "same-node", Generation: 1}, now)
	}
	if len(cache.values) != 2 || cache.order.Len() != 2 {
		t.Fatal("refreshes accumulated duplicate eviction entries")
	}
}
