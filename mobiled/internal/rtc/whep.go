package rtc

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// mediaSample wraps frame bytes for the track writer.
//
// Kept in one place because the duration fallback has to match everywhere: a
// zero duration makes pion stamp every sample at the same instant and the
// browser renders a single frame.
func mediaSample(frame []byte, dur time.Duration) media.Sample {
	if dur <= 0 {
		dur = 20 * time.Millisecond
	}
	return media.Sample{Data: frame, Duration: dur}
}

// HandleWHEP implements a minimal WHEP-style endpoint: the browser POSTs an SDP
// offer, the relay answers with `201 Created` and an SDP body.
//
// Signalling is the only browser-facing part of the media path; RTP/ICE go
// straight to this process.
func (r *Relay) HandleWHEP(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	if err := r.StartSource(); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	body, err := io.ReadAll(io.LimitReader(req.Body, 1<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if len(body) == 0 {
		http.Error(w, "empty offer", http.StatusBadRequest)
		return
	}

	offer := webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: string(body)}
	peer, track, err := r.newPeer()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	v := &viewer{peer: peer, track: track, quit: make(chan struct{})}

	// A viewer that never finishes ICE would otherwise sit in Connecting
	// forever, keeping the encoder alive.
	connectTimer := time.AfterFunc(connectTimeout, func() {
		log.Printf("rtc: viewer did not connect within %s, dropping", connectTimeout)
		r.RemoveViewer(v)
	})
	v.onConnected = func() { connectTimer.Stop() }

	peer.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		switch st {
		case webrtc.PeerConnectionStateConnected:
			v.onConnected()
		case webrtc.PeerConnectionStateFailed,
			webrtc.PeerConnectionStateClosed,
			webrtc.PeerConnectionStateDisconnected:
			// Every terminal-ish state must release the viewer, not just
			// Failed and Closed: a browser closed right after the SDP exchange
			// stops at Connecting, and a transient network drop lands in
			// Disconnected. Leaving those registered pins the viewer count
			// above zero and the phone keeps encoding for nobody.
			r.RemoveViewer(v)
		}
	})

	if err := peer.SetRemoteDescription(offer); err != nil {
		http.Error(w, "remote description: "+err.Error(), http.StatusBadRequest)
		_ = peer.Close()
		return
	}
	answer, err := peer.CreateAnswer(nil)
	if err != nil {
		http.Error(w, "create answer: "+err.Error(), http.StatusInternalServerError)
		_ = peer.Close()
		return
	}
	gatherDone := webrtc.GatheringCompletePromise(peer)
	if err := peer.SetLocalDescription(answer); err != nil {
		http.Error(w, "local description: "+err.Error(), http.StatusInternalServerError)
		_ = peer.Close()
		return
	}
	<-gatherDone

	r.AddViewer(v)

	w.Header().Set("Content-Type", "application/sdp")
	w.WriteHeader(http.StatusCreated)
	_, _ = fmt.Fprintf(w, "%s", peer.LocalDescription().SDP)
}

// newPeer builds a receive-only video peer connection.
func (r *Relay) newPeer() (*webrtc.PeerConnection, *webrtc.TrackLocalStaticSample, error) {
	se := webrtc.SettingEngine{}
	if r.opts.UDPPortMin != 0 && r.opts.UDPPortMax != 0 {
		se.SetEphemeralUDPPortRange(r.opts.UDPPortMin, r.opts.UDPPortMax)
	}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	peer, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: []webrtc.ICEServer{}})
	if err != nil {
		return nil, nil, err
	}

	// The phone's encoder emits H.264 High profile (SPS profile_idc 100), so the
	// negotiated fmtp must advertise a compatible profile and packetization-mode
	// 1 (FU-A). pion's default Baseline profile makes Chrome drop every frame.
	track, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeH264,
			ClockRate:   90000,
			SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f",
		},
		"video", "screen",
	)
	if err != nil {
		_ = peer.Close()
		return nil, nil, err
	}
	if _, err := peer.AddTrack(track); err != nil {
		_ = peer.Close()
		return nil, nil, err
	}

	peer.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}
		if b, err := json.Marshal(c.ToJSON()); err == nil {
			log.Printf("rtc: candidate %s", b)
		}
	})
	return peer, track, nil
}
