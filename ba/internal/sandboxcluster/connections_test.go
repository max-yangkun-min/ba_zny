package sandboxcluster

import (
	"context"
	"fmt"
	"io"
	"net"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/connectivity"
	"google.golang.org/grpc/credentials/insecure"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type poolTestService struct {
	healthpb.UnimplementedHealthServer
	started chan struct{}
	release chan struct{}
}

func checkPoolCredential(ctx context.Context, subject string) error {
	md, _ := metadata.FromIncomingContext(ctx)
	if got := md.Get("authorization"); len(got) != 1 || got[0] != "Bearer "+subject {
		return status.Error(codes.Unauthenticated, "wrong RPC credential")
	}
	return nil
}

func (s *poolTestService) Check(ctx context.Context, r *healthpb.HealthCheckRequest) (*healthpb.HealthCheckResponse, error) {
	if err := checkPoolCredential(ctx, r.Service); err != nil {
		return nil, err
	}
	if r.Service == "error" {
		return nil, status.Error(codes.Unavailable, "test failure")
	}
	if r.Service == "blocked" {
		close(s.started)
		select {
		case <-s.release:
		case <-ctx.Done():
			return nil, status.FromContextError(ctx.Err()).Err()
		}
	}
	return &healthpb.HealthCheckResponse{Status: healthpb.HealthCheckResponse_SERVING}, nil
}

func (s *poolTestService) Watch(r *healthpb.HealthCheckRequest, stream healthpb.Health_WatchServer) error {
	if err := checkPoolCredential(stream.Context(), r.Service); err != nil {
		return err
	}
	if err := stream.Send(&healthpb.HealthCheckResponse{Status: healthpb.HealthCheckResponse_SERVING}); err != nil {
		return err
	}
	close(s.started)
	select {
	case <-s.release:
		if r.Service == "error" {
			return status.Error(codes.Unavailable, "test stream failure")
		}
		return nil
	case <-stream.Context().Done():
		return status.FromContextError(stream.Context().Err()).Err()
	}
}

func startPoolService(t testing.TB) (string, *poolTestService) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	service := &poolTestService{started: make(chan struct{}), release: make(chan struct{})}
	server := grpc.NewServer()
	healthpb.RegisterHealthServer(server, service)
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	return listener.Addr().String(), service
}

func poolContext(subject string) context.Context {
	return metadata.AppendToOutgoingContext(context.Background(), "authorization", "Bearer "+subject)
}

func poolClient(t testing.TB, pool *connectionPool, target string) healthpb.HealthClient {
	t.Helper()
	conn, err := pool.connection(target)
	if err != nil {
		t.Fatal(err)
	}
	return healthpb.NewHealthClient(conn)
}

func poolEntry(pool *connectionPool, target string) (*connectionEntry, int) {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	entry := pool.byTarget[target]
	if entry == nil {
		return nil, 0
	}
	return entry, entry.users
}

func awaitPool(t testing.TB, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatal("connection lifecycle did not complete")
		}
		time.Sleep(time.Millisecond)
	}
}

func awaitPoolSignal(t testing.TB, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(3 * time.Second):
		t.Fatal("RPC never reached server")
	}
}

func TestPoolEvictionRetainsEndpointAndFreshCredentials(t *testing.T) {
	target, _ := startPoolService(t)
	pool := newConnectionPool(2, time.Hour)
	t.Cleanup(pool.close)
	client := poolClient(t, pool, target)
	for _, subject := range []string{"alice", "bob"} {
		if _, err := client.Check(poolContext(subject), &healthpb.HealthCheckRequest{Service: subject}); err != nil {
			t.Fatal(err)
		}
	}
	original, _ := poolEntry(pool, target)
	for i := range 20 {
		poolClient(t, pool, fmt.Sprintf("passthrough:///unused-%d", i))
	}
	if original.conn.GetState() != connectivity.Shutdown {
		t.Fatal("idle transport was retained after capacity eviction")
	}
	pool.mu.Lock()
	count := len(pool.byTarget)
	pool.mu.Unlock()
	if count > 2 {
		t.Fatalf("historical endpoints retained: %d", count)
	}
	// Generated clients and prepared environments can outlive an idle transport.
	if _, err := client.Check(poolContext("carol"), &healthpb.HealthCheckRequest{Service: "carol"}); err != nil {
		t.Fatalf("old handle did not reconnect to its original endpoint: %v", err)
	}
	replacement, _ := poolEntry(pool, target)
	if original.conn == replacement.conn {
		t.Fatal("closed transport was reused")
	}
}

func TestPoolEvictsOnlyUnusedTransports(t *testing.T) {
	for _, kind := range []string{"unary", "stream"} {
		t.Run(kind, func(t *testing.T) {
			target, service := startPoolService(t)
			pool := newConnectionPool(1, 20*time.Millisecond)
			t.Cleanup(pool.close)
			client := poolClient(t, pool, target)
			ctx, cancel := context.WithTimeout(poolContext("blocked"), 5*time.Second)
			defer cancel()
			result := make(chan error, 1)
			if kind == "unary" {
				go func() { _, err := client.Check(ctx, &healthpb.HealthCheckRequest{Service: "blocked"}); result <- err }()
			} else {
				stream, err := client.Watch(ctx, &healthpb.HealthCheckRequest{Service: "blocked"})
				if err != nil {
					t.Fatal(err)
				}
				if _, err := stream.Recv(); err != nil {
					t.Fatal(err)
				}
				go func() { _, err := stream.Recv(); result <- err }()
			}
			awaitPoolSignal(t, service.started)
			original, users := poolEntry(pool, target)
			if users != 1 {
				t.Fatalf("active call not held: %d", users)
			}
			for i := range 20 {
				poolClient(t, pool, fmt.Sprintf("passthrough:///pressure-%d", i))
			}
			// The generated Watch client already called CloseSend. Its receive
			// half and the unary call must both survive longer than the idle TTL.
			time.Sleep(60 * time.Millisecond)
			if original.conn.GetState() == connectivity.Shutdown {
				t.Fatal("active RPC was closed by capacity/idle eviction")
			}
			// A telemetry-like short call shares the transport without ending
			// the long operation or caching that operation's credential.
			if _, err := client.Check(poolContext("observer"), &healthpb.HealthCheckRequest{Service: "observer"}); err != nil {
				t.Fatal(err)
			}
			if _, users := poolEntry(pool, target); users != 1 {
				t.Fatalf("short call changed long holder: %d", users)
			}
			close(service.release)
			if err := <-result; err != nil && err != io.EOF {
				t.Fatal(err)
			}
			awaitPool(t, func() bool { return original.conn.GetState() == connectivity.Shutdown })
		})
	}
}

func TestPoolStreamCompletionReleasesExactlyOnce(t *testing.T) {
	for _, outcome := range []string{"eof", "error", "cancel", "unread-cancel", "shutdown"} {
		t.Run(outcome, func(t *testing.T) {
			target, service := startPoolService(t)
			pool := newConnectionPool(1, time.Hour)
			t.Cleanup(pool.close)
			ctx, cancel := context.WithTimeout(poolContext(outcome), 5*time.Second)
			defer cancel()
			finished := make(chan error, 2)
			stream, err := poolClient(t, pool, target).Watch(ctx, &healthpb.HealthCheckRequest{Service: outcome}, grpc.OnFinish(func(err error) { finished <- err }))
			if err != nil {
				t.Fatal(err)
			}
			awaitPoolSignal(t, service.started)
			original, _ := poolEntry(pool, target)
			if outcome != "unread-cancel" {
				if _, err := stream.Recv(); err != nil {
					t.Fatal(err)
				}
			}
			switch outcome {
			case "eof", "error":
				close(service.release)
			case "shutdown":
				pool.close()
			default:
				cancel()
			}
			if outcome != "unread-cancel" {
				_, err = stream.Recv()
				if outcome == "eof" && err != io.EOF || outcome == "error" && status.Code(err) != codes.Unavailable || outcome == "cancel" && status.Code(err) != codes.Canceled {
					t.Fatalf("stream outcome changed: %v", err)
				}
			}
			select {
			case <-finished:
			case <-time.After(3 * time.Second):
				t.Fatal("gRPC completion callback not delivered")
			}
			pool.mu.Lock()
			users := original.users
			pool.mu.Unlock()
			if users != 0 || len(finished) != 0 {
				t.Fatalf("stream lease/callback not released once: users=%d callbacks=%d", users, len(finished))
			}
		})
	}
}

func TestPoolStaleTimerCannotCloseReusedTransport(t *testing.T) {
	target, _ := startPoolService(t)
	pool := newConnectionPool(1, time.Hour)
	t.Cleanup(pool.close)
	poolClient(t, pool, target)
	original, _ := poolEntry(pool, target)
	oldDeadline := original.idleSince.Add(pool.idleTimeout)
	expire := func(now time.Time) {
		pool.mu.Lock()
		closed := pool.expireIdleLocked(now)
		pool.mu.Unlock()
		closeTransports(closed)
	}
	held, err := pool.acquire(context.Background(), target)
	if err != nil {
		t.Fatal(err)
	}
	expire(oldDeadline)
	if held.conn.GetState() == connectivity.Shutdown {
		t.Fatal("queued expiry closed an active RPC")
	}
	pool.release(held)
	expire(oldDeadline)
	if held.conn.GetState() == connectivity.Shutdown {
		t.Fatal("old timer expired a refreshed idle window")
	}
	expire(original.idleSince.Add(pool.idleTimeout))
	if held.conn.GetState() != connectivity.Shutdown {
		t.Fatal("current idle expiry did not release transport")
	}
	// A timer already queued before explicit shutdown/reset cannot clear the
	// replacement timer or close transports created after that reset.
	oldSweep := pool.timerEpoch
	pool.close()
	client := poolClient(t, pool, target)
	replacement, _ := poolEntry(pool, target)
	currentTimer := pool.timer
	pool.sweep(oldSweep)
	if replacement.conn.GetState() == connectivity.Shutdown || pool.timer != currentTimer {
		t.Fatal("pre-reset sweep affected replacement connection/timer")
	}
	if _, err := client.Check(poolContext("after-reset"), &healthpb.HealthCheckRequest{Service: "after-reset"}); err != nil {
		t.Fatal(err)
	}
}

func TestPoolErrorsAndConcurrentChurnReleaseLeases(t *testing.T) {
	target, _ := startPoolService(t)
	pool := newConnectionPool(2, time.Hour)
	t.Cleanup(pool.close)
	client := poolClient(t, pool, target)
	if _, err := client.Check(poolContext("error"), &healthpb.HealthCheckRequest{Service: "error"}); status.Code(err) != codes.Unavailable {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(poolContext("cancelled"))
	cancel()
	if _, err := client.Watch(ctx, &healthpb.HealthCheckRequest{Service: "cancelled"}); status.Code(err) != codes.Canceled {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for worker := range 8 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for iteration := range 10 {
				if _, err := client.Check(poolContext("worker"), &healthpb.HealthCheckRequest{Service: "worker"}); err != nil {
					t.Error(err)
				}
				if _, err := pool.connection(fmt.Sprintf("passthrough:///churn-%d-%d", worker, iteration)); err != nil {
					t.Error(err)
				}
			}
		}(worker)
	}
	wg.Wait()
	pool.mu.Lock()
	defer pool.mu.Unlock()
	if len(pool.byTarget) > 2 {
		t.Fatalf("unused endpoint count grew with churn: %d", len(pool.byTarget))
	}
	for _, entry := range pool.byTarget {
		if entry.users != 0 {
			t.Fatal("call error/cancellation leaked a lease")
		}
	}
}

// Compare the added ownership bookkeeping with an already shared raw channel;
// both cases use the same real loopback service and keep its transport warm.
func BenchmarkConnectionPoolInvoke(b *testing.B) {
	target, _ := startPoolService(b)
	for _, managed := range []bool{false, true} {
		name := "raw-shared"
		if managed {
			name = "managed-shared"
		}
		b.Run(name, func(b *testing.B) {
			var connection grpc.ClientConnInterface
			if managed {
				pool := newConnectionPool(2, time.Hour)
				b.Cleanup(pool.close)
				var err error
				connection, err = pool.connection(target)
				if err != nil {
					b.Fatal(err)
				}
			} else {
				conn, err := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithNoProxy())
				if err != nil {
					b.Fatal(err)
				}
				b.Cleanup(func() { _ = conn.Close() })
				connection = conn
			}
			client := healthpb.NewHealthClient(connection)
			ctx := poolContext("benchmark")
			request := &healthpb.HealthCheckRequest{Service: "benchmark"}
			if _, err := client.Check(ctx, request); err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				if _, err := client.Check(ctx, request); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
