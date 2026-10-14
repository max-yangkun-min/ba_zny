package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/redis/go-redis/v9"
)

// BusinessHandler runs an event's domain operation in Go. Identity is
// established at connect; the handler still authorizes the target resource.
// ErrPythonBusiness selects a retained device/replay capability, never a saved session owner.
var ErrPythonBusiness = errors.New("retained Python business capability")

type BusinessHandler func(context.Context, Identity, []any) (any, error)

// ConfigureBusiness is called during assembly, before accepting connections.
func (g *Gateway) ConfigureBusiness(handlers map[string]BusinessHandler) {
	g.business = handlers
}

var appendBusinessRecord = redis.NewScript(`
local prev = redis.call('GET', KEYS[2]) or '0-0'
local id = redis.call('XADD', KEYS[1], 'MAXLEN', '~', 100000, '*', 'prev', prev, 'record', ARGV[1])
redis.call('SET', KEYS[2], id)
return id
`)

// EmitRoom uses the existing ordered relay so every gateway replica receives
// the committed change and applies its normal room membership checks.
func (g *Gateway) EmitRoom(ctx context.Context, event, room string, payload any) error {
	raw, e := json.Marshal(record{Op: "emit", Event: event, To: room, Args: encode([]any{payload})})
	if e != nil {
		return e
	}
	return appendBusinessRecord.Run(ctx, g.redis, []string{prefix + "out", prefix + "tail"}, string(raw)).Err()
}

// PendingBusiness begins under ordered event delivery, then waits independently
// so a stop event can cancel a long input preparation on the same connection.
type PendingBusiness struct{ Wait func() (any, error) }
