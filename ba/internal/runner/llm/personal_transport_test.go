package llm

import (
	"context"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestPersonalModelPublicAddress(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "10.0.0.1", "169.254.169.254", "100.100.100.200", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "224.0.0.1"} {
		if PublicModelAddress(netip.MustParseAddr(ip)) {
			t.Errorf("%s was accepted", ip)
		}
	}
	for _, ip := range []string{"1.1.1.1", "2606:4700:4700::1111"} {
		if !PublicModelAddress(netip.MustParseAddr(ip)) {
			t.Errorf("%s was rejected", ip)
		}
	}
}

func TestPersonalModelRejectsPrivateDial(t *testing.T) {
	for _, target := range []string{"127.0.0.1:443", "[::1]:443", "127.0.0.1:80"} {
		if conn, err := dialPersonalModel(context.Background(), "tcp", target); err == nil {
			conn.Close()
			t.Errorf("%s was dialed", target)
		}
	}
}

func TestPersonalModelDialReservesTimeForFallback(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	totalDeadline, _ := ctx.Deadline()
	addresses := []netip.Addr{
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("2606:4700:4700::1111"),
		netip.MustParseAddr("1.1.1.1"),
	}
	attempts := 0
	conn, err := dialPublicModelAddresses(ctx, "tcp", "443", addresses,
		func(attempt context.Context, _, address string) (net.Conn, error) {
			attempts++
			deadline, ok := attempt.Deadline()
			switch attempts {
			case 1:
				if address != "[2606:4700:4700::1111]:443" || !ok || !deadline.Before(totalDeadline) {
					t.Fatalf("first attempt: %s deadline=%v", address, deadline)
				}
				return nil, context.DeadlineExceeded
			case 2:
				if address != "1.1.1.1:443" || attempt.Err() != nil {
					t.Fatalf("fallback: %s err=%v", address, attempt.Err())
				}
				client, peer := net.Pipe()
				t.Cleanup(func() { _ = peer.Close() })
				return client, nil
			default:
				t.Fatalf("unexpected dial to %s", address)
				return nil, nil
			}
		})
	if err != nil || attempts != 2 {
		t.Fatalf("attempts=%d err=%v", attempts, err)
	}
	_ = conn.Close()
}
