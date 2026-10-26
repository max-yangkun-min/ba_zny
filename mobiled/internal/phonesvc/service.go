// Package phonesvc wires the tunnel hub, the per-device relays and the adb
// wiring into the HTTP surface the backend proxies to.
//
// The surface is intentionally small and identical for every device: list the
// devices, report one device's health, and exchange WebRTC signalling. Nothing
// here is user-facing: labels and "which session may use this phone" live in the
// backend's database, not in the sandbox (the sandbox is not a trusted place to
// hold product authorization).
package phonesvc

import (
	"encoding/json"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/mobiled/internal/adbwiring"
	"github.com/blade-hq/blade-agent/mobiled/internal/hub"
	"github.com/blade-hq/blade-agent/mobiled/internal/rtc"
)

// Options configure a Service.
type Options struct {
	// Token is the service credential the backend presents on every request.
	Token string
	// ServerPath is the scrcpy-server binary on the host.
	ServerPath string
	// MaxSize/MaxFPS/BitrateMbps are the encoder knobs.
	MaxSize     int
	MaxFPS      int
	BitrateMbps int
	// UDPPortMin/Max bound the ICE port range.
	UDPPortMin uint16
	UDPPortMax uint16
}

// Service owns one container's worth of phones.
type Service struct {
	opts Options
	hub  *hub.Hub

	mu     sync.Mutex
	relays map[string]*rtc.Relay
	// nameFromID maps serial -> reported device name for the status payload.
	names map[string]string
	// lastSeen records when each device was last observed online.
	lastSeen map[string]time.Time
}

// New builds the service and its hub.
func New(opts Options) *Service {
	s := &Service{
		opts:     opts,
		relays:   make(map[string]*rtc.Relay),
		names:    make(map[string]string),
		lastSeen: make(map[string]time.Time),
	}
	s.hub = hub.New(hub.Config{
		Secret:   opts.Token,
		PortBase: 6411,
		PortSpan: 200,
		OnUp: func(d hub.Device) {
			s.mu.Lock()
			s.names[d.Serial] = d.Name
			s.lastSeen[d.Serial] = time.Now()
			s.mu.Unlock()
			// Point the container's adb client at the tunnel. Without this the
			// port is listening but adb has never heard of it.
			if err := adbwiring.Connect(d.Addr); err != nil {
				log.Printf("phonesvc: adb attach %s failed: %v", d.Addr, err)
			}
		},
		OnDown: func(d hub.Device) {
			adbwiring.Disconnect(d.Addr)
			s.dropRelay(d.Serial)
			s.mu.Lock()
			delete(s.names, d.Serial)
			delete(s.lastSeen, d.Serial)
			s.mu.Unlock()
		},
	})
	return s
}

// Hub exposes the tunnel hub for the WebSocket entry.
func (s *Service) Hub() *hub.Hub { return s.hub }

// Relay returns the pipeline for a device, creating it on first use.
//
// adbAddress is what goes into `adb -s`: for a tunnelled phone that is the
// loopback port the hub published (127.0.0.1:6411), NOT the phone's serial
// number. The serial is this process's device key; adb has never heard of it.
// Passing the serial here made every capture attempt fail with "device not
// found" — found only by running against a real phone.
func (s *Service) Relay(serial, adbAddress string) *rtc.Relay {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.relays[serial]; ok {
		return r
	}
	r := rtc.New(rtc.Options{
		Serial:      adbAddress,
		ServerPath:  s.opts.ServerPath,
		MaxSize:     s.opts.MaxSize,
		MaxFPS:      s.opts.MaxFPS,
		BitrateMbps: s.opts.BitrateMbps,
		UDPPortMin:  s.opts.UDPPortMin,
		UDPPortMax:  s.opts.UDPPortMax,
	})
	s.relays[serial] = r
	return r
}

func (s *Service) dropRelay(serial string) {
	s.mu.Lock()
	r, ok := s.relays[serial]
	delete(s.relays, serial)
	s.mu.Unlock()
	if ok {
		r.Close()
	}
}

// Close tears every device down.
func (s *Service) Close() {
	s.mu.Lock()
	relays := make([]*rtc.Relay, 0, len(s.relays))
	for _, r := range s.relays {
		relays = append(relays, r)
	}
	s.relays = make(map[string]*rtc.Relay)
	s.mu.Unlock()
	for _, r := range relays {
		r.Close()
	}
	s.hub.CloseAll()
}

// Routes builds the HTTP surface.
//
// Paths are fixed and the device is a query parameter, matching the prototype's
// console API so the ported frontend and the backend proxy stay trivial.
func (s *Service) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("/devices", s.auth(s.handleDevices))
	mux.HandleFunc("/device/status", s.auth(s.handleStatus))
	mux.HandleFunc("/whep", s.auth(s.handleWHEP))
	mux.HandleFunc("/ws/screen", s.auth(s.handleScreen))
	return mux
}

// auth rejects anything without the service token.
//
// The sandbox is root and runs agent code, so this is not a user-authorization
// check; it only stops a process inside the container from publishing a fake
// phone into the user's adb list. Cross-user isolation comes from the tunnel
// terminating in this container at all.
func (s *Service) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.opts.Token == "" {
			http.Error(w, "service token not configured", http.StatusUnauthorized)
			return
		}
		// The backend uses a bearer token; the sandbox-internal header is
		// accepted too so one convention can serve the mirror as well.
		presented := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if presented == "" {
			presented = r.Header.Get("X-Mobiled-Token")
		}
		if len(presented) != len(s.opts.Token) || !constantTimeEqual(presented, s.opts.Token) {
			http.Error(w, "bad token", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func (s *Service) handleDevices(w http.ResponseWriter, _ *http.Request) {
	devices := s.hub.Devices()
	type view struct {
		Serial         string `json:"serial"`
		Name           string `json:"name"`
		Addr           string `json:"addr"`
		Model          string `json:"model"`
		AndroidVersion string `json:"android_version"`
		ConnectedAt    string `json:"connected_at"`
		// Watching reports whether a viewer is pulling frames right now.
		Watching bool `json:"watching"`
		// AdbOnline reports whether the container's own adb server lists this
		// device as usable. The tunnel being up is not enough: adb still has to
		// authenticate and attach before `adb shell` works.
		AdbOnline bool `json:"adb_online"`
	}
	out := make([]view, 0, len(devices))
	for _, d := range devices {
		out = append(out, view{
			Serial:         d.Serial,
			Name:           d.Name,
			Addr:           d.Addr,
			Model:          d.Model,
			AndroidVersion: d.AndroidVersion,
			ConnectedAt:    d.ConnectedAt.Format(time.RFC3339),
			Watching:       s.Relay(d.Serial, d.Addr).ViewerCount() > 0,
			AdbOnline:      adbwiring.Present(d.Addr),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ConnectedAt < out[j].ConnectedAt })
	writeJSON(w, http.StatusOK, map[string]any{"devices": out})
}

func (s *Service) handleStatus(w http.ResponseWriter, r *http.Request) {
	serial := r.URL.Query().Get("device")
	if serial == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing device"})
		return
	}
	device, online := s.hub.Lookup(serial)
	status := s.Relay(serial, device.Addr).Status()
	payload := map[string]any{
		"serial": serial,
		"online": online,
		"pipeline": map[string]any{
			"running":           status.Running,
			"last_frame_ago_ms": status.LastFrameAgoMs,
			"viewers":           status.Viewers,
			"width":             status.Width,
			"height":            status.Height,
			"codec":             status.Codec,
			"start_error":       status.StartError,
		},
	}
	if online {
		payload["adb_addr"] = device.Addr
		payload["name"] = device.Name
		payload["model"] = device.Model
		payload["android_version"] = device.AndroidVersion
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Service) handleWHEP(w http.ResponseWriter, r *http.Request) {
	serial := r.URL.Query().Get("device")
	if serial == "" {
		http.Error(w, "missing device", http.StatusBadRequest)
		return
	}
	device, online := s.hub.Lookup(serial)
	if !online {
		http.Error(w, "device offline", http.StatusConflict)
		return
	}
	s.Relay(serial, device.Addr).HandleWHEP(w, r)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func constantTimeEqual(a, b string) bool {
	var diff byte
	for i := 0; i < len(a); i++ {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}
