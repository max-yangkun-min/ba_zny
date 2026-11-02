package sandboxcluster

import (
	"container/list"
	"sync"
	"time"
)

type cached struct {
	route   Route
	until   time.Time
	element *list.Element
}

type routeCache struct {
	sync.Mutex
	values   map[string]cached
	order    list.List
	capacity int
}

func newRouteCache(capacity int) *routeCache {
	return &routeCache{values: make(map[string]cached), capacity: capacity}
}

func (c *routeCache) removeFirst() {
	first := c.order.Front()
	delete(c.values, first.Value.(string))
	c.order.Remove(first)
}

func (c *routeCache) get(user string, now time.Time) (Route, bool) {
	c.Lock()
	defer c.Unlock()
	entry, ok := c.values[user]
	return entry.route, ok && now.Before(entry.until)
}

// retained is a routing hint, never a runtime grant. Retention is bounded by
// capacity; freshness expiry must not erase an otherwise usable node binding.
func (c *routeCache) retained(user string) (Route, bool) {
	c.Lock()
	defer c.Unlock()
	entry, ok := c.values[user]
	return entry.route, ok
}

func (c *routeCache) put(user string, route Route, now time.Time) Route {
	c.Lock()
	defer c.Unlock()
	if previous, ok := c.values[user]; ok && previous.route.Generation > route.Generation {
		return previous.route
	}
	if previous, ok := c.values[user]; ok {
		c.order.Remove(previous.element)
		delete(c.values, user)
	}
	for c.order.Len() >= c.capacity {
		c.removeFirst()
	}
	element := c.order.PushBack(user)
	c.values[user] = cached{route: route, until: now.Add(2 * time.Second), element: element}
	return route
}
