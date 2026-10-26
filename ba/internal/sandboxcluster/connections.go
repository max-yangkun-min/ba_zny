package sandboxcluster

import (
	"container/list"
	"context"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
)

// The limit applies only to unused transports, never to nodes or active RPCs.
// Keep grpc-go's existing 30-minute idle window for warm connection reuse.
var connections = newConnectionPool(256, 30*time.Minute)

type connectionPool struct {
	mu          sync.Mutex
	byTarget    map[string]*connectionEntry
	order       list.List
	idleCount   int
	maxIdle     int
	idleTimeout time.Duration
	timer       *time.Timer
	timerEpoch  uint64
}

type connectionEntry struct {
	conn      *grpc.ClientConn
	handle    *managedConnection
	users     int
	element   *list.Element
	idle      bool
	idleSince time.Time
	retired   bool
}

// A handle keeps only its endpoint, not a transport. Eviction cannot leave a
// prepared environment or long-lived generated client holding a closed conn.
type managedConnection struct {
	pool   *connectionPool
	target string
}

func newConnectionPool(maxIdle int, idleTimeout time.Duration) *connectionPool {
	return &connectionPool{byTarget: make(map[string]*connectionEntry), maxIdle: maxIdle, idleTimeout: idleTimeout}
}

// Connection shares one transport per endpoint. Credentials remain RPC metadata.
func Connection(target string) (grpc.ClientConnInterface, error) {
	return connections.connection(target)
}

func (p *connectionPool) createLocked(target string) (*connectionEntry, error) {
	conn, err := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithNoProxy())
	if err != nil {
		return nil, err
	}
	entry := &connectionEntry{conn: conn, handle: &managedConnection{pool: p, target: target}}
	entry.element = p.order.PushBack(entry)
	p.byTarget[target] = entry
	return entry, nil
}

func (p *connectionPool) connection(target string) (grpc.ClientConnInterface, error) {
	p.mu.Lock()
	if entry := p.byTarget[target]; entry != nil {
		p.mu.Unlock()
		return entry.handle, nil
	}
	entry, err := p.createLocked(target)
	var evicted []*grpc.ClientConn
	if err == nil {
		p.markIdleLocked(entry)
		evicted = p.trimLocked()
	}
	p.mu.Unlock()
	closeTransports(evicted)
	if err != nil {
		return nil, err
	}
	return entry.handle, nil
}

func (p *connectionPool) acquire(ctx context.Context, target string) (*connectionEntry, error) {
	if err := ctx.Err(); err != nil {
		return nil, status.FromContextError(err).Err()
	}
	p.mu.Lock()
	entry := p.byTarget[target]
	if entry == nil {
		var err error
		entry, err = p.createLocked(target)
		if err != nil {
			p.mu.Unlock()
			return nil, err
		}
	}
	if entry.idle {
		entry.idle = false
		p.idleCount--
	}
	entry.users++
	p.mu.Unlock()
	return entry, nil
}

func (p *connectionPool) release(entry *connectionEntry) {
	p.mu.Lock()
	entry.users--
	var evicted []*grpc.ClientConn
	if entry.users == 0 && !entry.retired {
		p.markIdleLocked(entry)
		evicted = p.trimLocked()
	}
	p.mu.Unlock()
	closeTransports(evicted)
}

func (p *connectionPool) markIdleLocked(entry *connectionEntry) {
	entry.idle = true
	entry.idleSince = time.Now()
	p.idleCount++
	p.order.MoveToBack(entry.element)
	p.scheduleLocked(entry.idleSince)
}

// One timer per pool, not per RPC: warm traffic updates timestamps and
// existing list elements without allocating timers or eviction records.
func (p *connectionPool) scheduleLocked(now time.Time) {
	if p.timer != nil || p.idleCount == 0 {
		return
	}
	for element := p.order.Front(); element != nil; element = element.Next() {
		entry := element.Value.(*connectionEntry)
		if entry.idle {
			delay := entry.idleSince.Add(p.idleTimeout).Sub(now)
			p.timerEpoch++
			epoch := p.timerEpoch
			p.timer = time.AfterFunc(delay, func() { p.sweep(epoch) })
			return
		}
	}
}

func (p *connectionPool) sweep(epoch uint64) {
	p.mu.Lock()
	if epoch != p.timerEpoch {
		p.mu.Unlock()
		return
	}
	p.timer = nil
	now := time.Now()
	expired := p.expireIdleLocked(now)
	p.scheduleLocked(now)
	p.mu.Unlock()
	closeTransports(expired)
}

func (p *connectionPool) expireIdleLocked(now time.Time) (expired []*grpc.ClientConn) {
	for element := p.order.Front(); element != nil; {
		entry := element.Value.(*connectionEntry)
		element = element.Next()
		if !entry.idle {
			continue
		}
		// Only idle entries are ordered by the time their last RPC ended.
		if entry.idleSince.Add(p.idleTimeout).After(now) {
			break
		}
		p.detachLocked(entry)
		expired = append(expired, entry.conn)
	}
	return expired
}

func (p *connectionPool) detachLocked(entry *connectionEntry) {
	delete(p.byTarget, entry.handle.target)
	entry.retired = true
	p.order.Remove(entry.element)
	if entry.idle {
		entry.idle = false
		p.idleCount--
	}
}

func (p *connectionPool) trimLocked() (evicted []*grpc.ClientConn) {
	for element := p.order.Front(); element != nil && p.idleCount > p.maxIdle; {
		entry := element.Value.(*connectionEntry)
		element = element.Next()
		if !entry.idle {
			continue
		}
		p.detachLocked(entry)
		evicted = append(evicted, entry.conn)
	}
	return evicted
}

func closeTransports(connections []*grpc.ClientConn) {
	for _, conn := range connections {
		_ = conn.Close()
	}
}

func (c *managedConnection) Invoke(ctx context.Context, method string, args, reply any, opts ...grpc.CallOption) error {
	entry, err := c.pool.acquire(ctx, c.target)
	if err != nil {
		return err
	}
	defer c.pool.release(entry)
	return entry.conn.Invoke(ctx, method, args, reply, opts...)
}

func (c *managedConnection) NewStream(ctx context.Context, desc *grpc.StreamDesc, method string, opts ...grpc.CallOption) (grpc.ClientStream, error) {
	entry, err := c.pool.acquire(ctx, c.target)
	if err != nil {
		return nil, err
	}
	var once sync.Once
	release := func() { once.Do(func() { c.pool.release(entry) }) }
	// grpc-go owns stream completion, including EOF, errors and cancellation.
	// Do not release at CloseSend: it only closes one half of a duplex stream.
	options := append([]grpc.CallOption{grpc.OnFinish(func(error) { release() })}, opts...)
	stream, err := entry.conn.NewStream(ctx, desc, method, options...)
	if err != nil {
		release()
	}
	return stream, err
}

// CloseConnections is explicit shutdown/reset, not automatic idle eviction.
func CloseConnections() { connections.close() }

func (p *connectionPool) close() {
	p.mu.Lock()
	p.timerEpoch++
	if p.timer != nil {
		p.timer.Stop()
		p.timer = nil
	}
	all := make([]*grpc.ClientConn, 0, len(p.byTarget))
	for _, entry := range p.byTarget {
		p.detachLocked(entry)
		all = append(all, entry.conn)
	}
	p.mu.Unlock()
	closeTransports(all)
}
