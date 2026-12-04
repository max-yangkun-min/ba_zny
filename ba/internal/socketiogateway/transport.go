package socketiogateway

import (
	"time"

	"github.com/zishang520/socket.io/servers/socket/v3"
)

type peerTransport interface {
	emit(string, []any, time.Duration) error
	close()
	writable() bool
	rooms() []string
	join(string)
	leave(string)
}

func (p *peer) emit(event string, args ...any) error {
	if p.transport != nil {
		return p.transport.emit(event, args, 0)
	}
	return p.socket.Emit(event, args...)
}
func (p *peer) emitAck(timeout time.Duration, event string, args ...any) error {
	if p.transport != nil {
		return p.transport.emit(event, args, timeout)
	}
	return p.socket.Timeout(timeout).Emit(event, args...)
}
func (p *peer) close() {
	if p.transport != nil {
		p.transport.close()
	} else {
		p.socket.Conn().Close(true)
	}
}
func (p *peer) writable() bool {
	if p.transport != nil {
		return p.transport.writable()
	}
	return p.socket.Conn().Transport().Writable()
}
func (p *peer) rooms() []string {
	if p.transport != nil {
		return p.transport.rooms()
	}
	rooms := []string{}
	for _, room := range p.socket.Rooms().Keys() {
		rooms = append(rooms, string(room))
	}
	return rooms
}
func (p *peer) hasRoom(room string) bool {
	if p.transport != nil {
		for _, r := range p.transport.rooms() {
			if r == room {
				return true
			}
		}
		return false
	}
	return p.socket.Rooms().Has(socket.Room(room))
}
func (p *peer) join(room string) {
	if p.transport != nil {
		p.transport.join(room)
	} else {
		p.socket.Join(socket.Room(room))
	}
}
func (p *peer) leave(room string) {
	if p.transport != nil {
		p.transport.leave(room)
	} else {
		p.socket.Leave(socket.Room(room))
	}
}

func (p *peer) receivesRelay() bool {
	return p.ctx == nil || (p.ready.Load() && p.ctx.Err() == nil)
}
