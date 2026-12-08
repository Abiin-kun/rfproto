package rfphone

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// h264Capability is what the phone offers. rfproto registers H.264 with
// profile-level-id 42e01f and packetization-mode 1 (native_media.go), and its
// FFmpeg decoder accepts any profile the Android encoder actually produces.
var h264Capability = webrtc.RTPCodecCapability{
	MimeType:    webrtc.MimeTypeH264,
	ClockRate:   90000,
	SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
	RTCPFeedback: []webrtc.RTCPFeedback{
		{Type: "nack"}, {Type: "nack", Parameter: "pli"}, {Type: "ccm", Parameter: "fir"},
	},
}

var opusCapability = webrtc.RTPCodecCapability{
	MimeType:    webrtc.MimeTypeOpus,
	ClockRate:   48000,
	Channels:    2,
	SDPFmtpLine: "minptime=10;useinbandfec=1",
}

// peer is one send-only WebRTC session carrying exactly one track: rfproto
// rejects offers with more than one media track.
type peer struct {
	pc     *webrtc.PeerConnection
	track  *webrtc.TrackLocalStaticSample
	sender *webrtc.RTPSender

	mu        sync.Mutex
	remoteSet bool
	pending   []webrtc.ICECandidateInit
	closed    bool
}

// newPeer creates the connection and its track. onState receives connection
// state changes; onKeyFrame is called when the PC asks for a keyframe.
func newPeer(video bool, onState func(webrtc.PeerConnectionState), onKeyFrame func()) (*peer, error) {
	engine := &webrtc.MediaEngine{}
	capability, kind, payloadType := opusCapability, webrtc.RTPCodecTypeAudio, webrtc.PayloadType(111)
	if video {
		capability, kind, payloadType = h264Capability, webrtc.RTPCodecTypeVideo, 102
	}
	if err := engine.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: capability, PayloadType: payloadType}, kind); err != nil {
		return nil, err
	}
	registry := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(engine, registry); err != nil {
		return nil, err
	}
	var settings webrtc.SettingEngine
	// rfproto advertises IPv4 LAN addresses; keeping ICE on UDPv4 avoids
	// slow checks on link-local IPv6 pairs.
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	// The phone is the controlling ICE agent. rfproto's checks often reach it
	// before rfproto's trickled candidates do, which makes the PC's address a
	// peer-reflexive candidate; Pion would wait a second before nominating
	// it. Every pair here is a direct LAN or USB path, so nominate at once.
	settings.SetPrflxAcceptanceMinWait(0)
	api := webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithInterceptorRegistry(registry), webrtc.WithSettingEngine(settings))
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		BundlePolicy:  webrtc.BundlePolicyMaxBundle,
		RTCPMuxPolicy: webrtc.RTCPMuxPolicyRequire,
	})
	if err != nil {
		return nil, err
	}
	id := "audio"
	if video {
		id = "video"
	}
	track, err := webrtc.NewTrackLocalStaticSample(capability, id, "rfphone")
	if err != nil {
		_ = pc.Close()
		return nil, err
	}
	transceiver, err := pc.AddTransceiverFromTrack(track, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
	if err != nil {
		_ = pc.Close()
		return nil, err
	}
	p := &peer{pc: pc, track: track, sender: transceiver.Sender()}
	pc.OnConnectionStateChange(onState)
	go p.readRTCP(onKeyFrame)
	return p, nil
}

func (p *peer) readRTCP(onKeyFrame func()) {
	for {
		packets, _, err := p.sender.ReadRTCP()
		if err != nil {
			return
		}
		for _, packet := range packets {
			switch packet.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				if onKeyFrame != nil {
					onKeyFrame()
				}
			}
		}
	}
}

// offer creates the local offer and waits for host candidate gathering, so the
// SDP already carries this side's candidates. rfproto only accepts trickled
// candidates for a session after it has seen the offer, so sending a complete
// offer avoids an ordering race entirely.
func (p *peer) offer() (string, error) {
	offer, err := p.pc.CreateOffer(nil)
	if err != nil {
		return "", err
	}
	gathered := webrtc.GatheringCompletePromise(p.pc)
	if err := p.pc.SetLocalDescription(offer); err != nil {
		return "", err
	}
	select {
	case <-gathered:
	case <-time.After(5 * time.Second):
	}
	local := p.pc.LocalDescription()
	if local == nil {
		return "", errors.New("no local description")
	}
	b, err := json.Marshal(rtcDescription{Type: "offer", SDP: local.SDP})
	return string(b), err
}

func (p *peer) setAnswer(encoded string) error {
	var answer rtcDescription
	if err := json.Unmarshal([]byte(encoded), &answer); err != nil {
		return fmt.Errorf("invalid answer: %w", err)
	}
	if answer.Type != "answer" || answer.SDP == "" {
		return errors.New("the PC did not send a WebRTC answer")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	if p.remoteSet {
		return errors.New("duplicate WebRTC answer")
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}); err != nil {
		return err
	}
	p.remoteSet = true
	for _, c := range p.pending {
		if err := p.pc.AddICECandidate(c); err != nil {
			return err
		}
	}
	p.pending = nil
	return nil
}

func (p *peer) addCandidate(encoded string) error {
	var c wireCandidate
	if err := json.Unmarshal([]byte(encoded), &c); err != nil {
		return fmt.Errorf("invalid ICE candidate: %w", err)
	}
	if c.Candidate == "" {
		return nil
	}
	mid, label := c.ID, c.Label
	init := webrtc.ICECandidateInit{Candidate: c.Candidate, SDPMid: &mid, SDPMLineIndex: &label}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil
	}
	if !p.remoteSet {
		if len(p.pending) >= 64 {
			return errors.New("too many early ICE candidates")
		}
		p.pending = append(p.pending, init)
		return nil
	}
	return p.pc.AddICECandidate(init)
}

func (p *peer) write(data []byte, duration time.Duration) error {
	return p.track.WriteSample(media.Sample{Data: data, Duration: duration})
}

func (p *peer) close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.mu.Unlock()
	_ = p.pc.Close()
}

// opusDuration returns the audio duration of one Opus packet from its TOC byte
// (RFC 6716 section 3.1), so RTP timestamps advance exactly.
func opusDuration(packet []byte) time.Duration {
	if len(packet) == 0 {
		return 0
	}
	toc := packet[0]
	config := int(toc >> 3)
	var frame time.Duration
	switch {
	case config < 12: // SILK-only: 10, 20, 40, 60 ms
		frame = []time.Duration{10, 20, 40, 60}[config%4] * time.Millisecond
	case config < 16: // Hybrid: 10, 20 ms
		frame = []time.Duration{10, 20}[config%2] * time.Millisecond
	default: // CELT-only: 2.5, 5, 10, 20 ms
		frame = []time.Duration{2500, 5000, 10000, 20000}[config%4] * time.Microsecond
	}
	frames := 1
	switch toc & 3 {
	case 1, 2:
		frames = 2
	case 3:
		if len(packet) < 2 {
			return 0
		}
		frames = int(packet[1] & 0x3f)
	}
	d := frame * time.Duration(frames)
	if d > 120*time.Millisecond {
		return 0
	}
	return d
}
