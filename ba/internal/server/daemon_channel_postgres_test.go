//go:build acceptance

package server

import "testing"

func TestDaemonChannelPostgres(t *testing.T) {
	testDaemonRegistration(t, postgresStore(t))
}
