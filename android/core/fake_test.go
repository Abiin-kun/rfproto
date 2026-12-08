package rfphone

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/interceptor"
	"github.com/pion/webrtc/v4"
)

// fakePlatform records every call the core makes, as text events.
type fakePlatform struct {
	events chan string
	mu     sync.Mutex
	logs   []string
	saved  string
	apps   string
	status string
	audio  string
}

func newFakePlatform() *fakePlatform {
	return &fakePlatform{
		events: make(chan string, 1024),
		apps:   `[{"pkg":"com.example.notes","cmp":"com.example.notes/.Main","name":"Notes","userId":0},{"pkg":"","cmp":"x"},{"pkg":"com.example.notes","cmp":"com.example.notes/.Main","name":"dup","userId":0}]`,
		status: `{"battery":80,"isCharging":true,"wifi":true,"screen":true,"usbReady":false,"model":"Pixel"}`,
	}
}

func (f *fakePlatform) emit(format string, args ...any) {
	select {
	case f.events <- fmt.Sprintf(format, args...):
	default:
	}
}

func (f *fakePlatform) Log(line string) {
	f.mu.Lock()
	f.logs = append(f.logs, line)
	f.mu.Unlock()
}
func (f *fakePlatform) StateChanged(state, detail string) { f.emit("state %s %s", state, detail) }
func (f *fakePlatform) PairingSaved(record string) {
	f.mu.Lock()
	f.saved = record
	f.mu.Unlock()
	f.emit("saved")
}
func (f *fakePlatform) Apps() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.apps
}
func (f *fakePlatform) Status() string { return f.status }
func (f *fakePlatform) AudioUnavailable() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.audio
}
func (f *fakePlatform) set(field *string, v string) {
	f.mu.Lock()
	*field = v
	f.mu.Unlock()
}
func (f *fakePlatform) OpenDisplay(id int64, w, h, dpi int32, pkg, cmp string, user int32) {
	f.emit("open %d %dx%d %d %s %s %d", id, w, h, dpi, pkg, cmp, user)
}
func (f *fakePlatform) ResizeDisplay(id int64, w, h, dpi int32) {
	f.emit("resize %d %dx%d %d", id, w, h, dpi)
}
func (f *fakePlatform) CloseDisplay(id int64)        { f.emit("close %d", id) }
func (f *fakePlatform) RequestKeyFrame(id int64)     { f.emit("keyframe %d", id) }
func (f *fakePlatform) Input(id int64, event string) { f.emit("input %d %s", id, event) }
func (f *fakePlatform) StartAudio()                  { f.emit("startaudio") }
func (f *fakePlatform) StopAudio()                   { f.emit("stopaudio") }

// wait returns the first event with the prefix, skipping others.
func (f *fakePlatform) wait(t *testing.T, prefix string) string {
	t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case e := <-f.events:
			if strings.HasPrefix(e, prefix) {
				return e
			}
		case <-deadline:
			f.mu.Lock()
			t.Fatalf("no %q event; log:\n%s", prefix, strings.Join(f.logs, "\n"))
			f.mu.Unlock()
		}
	}
}

// ---- fake PC, framed like rfproto ----

type testSvcMsg struct { // rfproto probe.go svcMsg
	DeviceID     string `json:"deviceId,omitempty"`
	SrcServiceID int    `json:"srcServiceId"`
	ServiceID    int    `json:"serviceId"`
	MsgID        int64  `json:"msgId"`
	SenderID     int64  `json:"senderId"`
	Data         any    `json:"data"`
}

type testCommand struct { // rfproto streamCommandData
	Ver  string `json:"ver"`
	Cmd  int    `json:"cmd"`
	Data any    `json:"data,omitempty"`
}

type fakePC struct {
	t      *testing.T
	srv    *httptest.Server
	conns  chan *websocket.Conn
	id     string
	token  string
	invite string
}

func newFakePC(t *testing.T) *fakePC {
	pc := &fakePC{t: t, conns: make(chan *websocket.Conn, 4), id: "UENJREVOVElUWTAxMjM0NQ==", token: "invite-token"}
	up := websocket.Upgrader{}
	pc.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/readyfor/" {
			http.NotFound(w, r)
			return
		}
		c, err := up.Upgrade(w, r, nil)
		if err == nil {
			pc.conns <- c
		}
	}))
	t.Cleanup(pc.srv.Close)
	sum := sha256.Sum256(pc.srv.Certificate().Raw)
	u, _ := url.Parse(pc.srv.URL)
	host, port, _ := net.SplitHostPort(u.Host)
	p, _ := strconv.Atoi(port)
	pc.invite = testInvite(t, pc.id, "Test PC", base64.StdEncoding.EncodeToString(sum[:]), pc.token, []string{host}, "Test PC", p)
	return pc
}

func (pc *fakePC) accept() *pcLink {
	select {
	case c := <-pc.conns:
		l := &pcLink{t: pc.t, c: c, pc: pc}
		pc.t.Cleanup(func() { _ = c.Close() })
		return l
	case <-time.After(20 * time.Second):
		pc.t.Fatal("the phone did not connect")
		return nil
	}
}

type pcLink struct {
	t  *testing.T
	c  *websocket.Conn
	pc *fakePC
	mu sync.Mutex
	n  int64
}

type frame struct {
	ServiceID    int             `json:"serviceId"`
	SrcServiceID int             `json:"srcServiceId"`
	DeviceID     string          `json:"deviceId"`
	SenderID     int64           `json:"senderId"`
	Data         json.RawMessage `json:"data"`
}

func (l *pcLink) send(service int, data any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.n++
	b, _ := json.Marshal(testSvcMsg{DeviceID: l.pc.id, SrcServiceID: service, ServiceID: service, MsgID: l.n, Data: data})
	if err := l.c.WriteMessage(websocket.TextMessage, b); err != nil {
		l.t.Errorf("fake PC write: %v", err)
	}
}

func (l *pcLink) cmd(service, cmd int, data any) {
	l.send(service, testCommand{Ver: "1", Cmd: cmd, Data: data})
}

func (l *pcLink) read() frame {
	l.t.Helper()
	_ = l.c.SetReadDeadline(time.Now().Add(20 * time.Second))
	_, b, err := l.c.ReadMessage()
	if err != nil {
		l.t.Fatalf("fake PC read: %v", err)
	}
	var f frame
	if err := json.Unmarshal(b, &f); err != nil {
		l.t.Fatalf("frame %s: %v", b, err)
	}
	return f
}

// readCmd returns the data of the next frame on service with data.cmd == cmd,
// skipping other frames.
func (l *pcLink) readCmd(service, cmd int) json.RawMessage {
	l.t.Helper()
	for i := 0; i < 200; i++ {
		f := l.read()
		if f.ServiceID != service {
			continue
		}
		var c struct {
			Cmd  *int            `json:"cmd"`
			Data json.RawMessage `json:"data"`
		}
		if json.Unmarshal(f.Data, &c) == nil && c.Cmd != nil && *c.Cmd == cmd {
			if c.Data == nil {
				return f.Data
			}
			return c.Data
		}
	}
	l.t.Fatalf("no service %d cmd %d", service, cmd)
	return nil
}

// streamPhoneData copies the fields rfproto reads from the phone (streaming.go).
type streamPhoneData struct {
	SessionID    int64  `json:"sessionId"`
	RequestID    int32  `json:"requestId"`
	Pkg          string `json:"pkg"`
	Cmp          string `json:"cmp"`
	UserID       int    `json:"userId"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
	DisplayID    *int   `json:"displayId"`
	State        *int   `json:"state"`
	Error        int    `json:"error"`
	Msg          string `json:"msg"`
	SupportTouch *bool  `json:"supportTouch"`
	IsWebRTC     int    `json:"isWebRTC"`
	WebRTCData   string `json:"webRTCData"`
	Protocol     int    `json:"protocol"`
	ProtocolData string `json:"protocolData"`
	Success      *bool  `json:"success"`
}

func decode[T any](t *testing.T, raw json.RawMessage) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
	return v
}

// pcPeer answers the phone's offer the way rfproto native_media.go does: the
// same codec registrations, interceptors and bundle policy.
type pcPeer struct {
	pc      *webrtc.PeerConnection
	packets chan uint8 // payload types received
}

func newPCPeer(t *testing.T, kind string) *pcPeer {
	t.Helper()
	engine := &webrtc.MediaEngine{}
	if kind == "audio" {
		if err := engine.RegisterCodec(webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2,
			SDPFmtpLine: "minptime=10;useinbandfec=1"}, PayloadType: 111}, webrtc.RTPCodecTypeAudio); err != nil {
			t.Fatal(err)
		}
	} else {
		feedback := []webrtc.RTCPFeedback{{Type: "nack"}, {Type: "nack", Parameter: "pli"}}
		parameters := []webrtc.RTPCodecParameters{
			{RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000, RTCPFeedback: feedback}, PayloadType: 96},
			{RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP9, ClockRate: 90000, SDPFmtpLine: "profile-id=0", RTCPFeedback: feedback}, PayloadType: 98},
			{RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP9, ClockRate: 90000, SDPFmtpLine: "profile-id=2", RTCPFeedback: feedback}, PayloadType: 100},
		}
		payload := webrtc.PayloadType(102)
		for _, profile := range []string{"42001f", "42e01f", "4d001f", "64001f"} {
			for _, mode := range []string{"1", "0"} {
				parameters = append(parameters, webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
					MimeType: webrtc.MimeTypeH264, ClockRate: 90000, RTCPFeedback: feedback,
					SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=" + mode + ";profile-level-id=" + profile}, PayloadType: payload})
				payload += 2
			}
		}
		for _, codec := range parameters {
			if err := engine.RegisterCodec(codec, webrtc.RTPCodecTypeVideo); err != nil {
				t.Fatal(err)
			}
			rtx := webrtc.RTPCodecParameters{RTPCodecCapability: webrtc.RTPCodecCapability{
				MimeType: webrtc.MimeTypeRTX, ClockRate: 90000, SDPFmtpLine: fmt.Sprintf("apt=%d", codec.PayloadType)}, PayloadType: codec.PayloadType + 1}
			if err := engine.RegisterCodec(rtx, webrtc.RTPCodecTypeVideo); err != nil {
				t.Fatal(err)
			}
		}
	}
	registry := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(engine, registry); err != nil {
		t.Fatal(err)
	}
	api := webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithInterceptorRegistry(registry))
	pc, err := api.NewPeerConnection(webrtc.Configuration{BundlePolicy: webrtc.BundlePolicyMaxBundle, RTCPMuxPolicy: webrtc.RTCPMuxPolicyRequire})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	p := &pcPeer{pc: pc, packets: make(chan uint8, 4096)}
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		for {
			pkt, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			select {
			case p.packets <- pkt.PayloadType:
			default:
			}
		}
	})
	return p
}

// answer applies the phone's offer and returns rfproto's answer encoding plus
// the trickled candidates, encoded like rfproto streamWireCandidate.
func (p *pcPeer) answer(t *testing.T, offerJSON string) (string, []string) {
	t.Helper()
	var offer rtcDescription
	if err := json.Unmarshal([]byte(offerJSON), &offer); err != nil || offer.Type != "offer" {
		t.Fatalf("offer %q: %v", offerJSON, err)
	}
	if n := strings.Count(offer.SDP, "\nm="); n != 1 {
		t.Fatalf("offer has %d media sections", n)
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(p.pc)
	answer, err := p.pc.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	// rfproto sends the answer first and trickles its candidates afterwards.
	local := answer
	if err := p.pc.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	encoded, _ := json.Marshal(rtcDescription{Type: "answer", SDP: local.SDP})
	var candidates []string
	for _, line := range strings.Split(p.pc.LocalDescription().SDP, "\r\n") {
		if strings.HasPrefix(line, "a=candidate:") {
			c, _ := json.Marshal(wireCandidate{Type: "candidate", ID: "0", Label: 0, Candidate: strings.TrimPrefix(line, "a=")})
			candidates = append(candidates, string(c))
		}
	}
	if len(candidates) == 0 {
		t.Fatal("no PC candidates")
	}
	return string(encoded), candidates
}

func (p *pcPeer) waitPacket(t *testing.T, pt uint8) {
	t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case got := <-p.packets:
			if got == pt {
				return
			}
		case <-deadline:
			t.Fatalf("no RTP packet with payload type %d", pt)
		}
	}
}
