package rfphone

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// authHello copies rfproto peers.go: the fields the PC checks in the hello.
type authHello struct {
	ServiceID    *int `json:"serviceId"`
	SrcServiceID *int `json:"srcServiceId"`
	Data         struct {
		Cmd    *int   `json:"cmd"`
		Paired int    `json:"paired"`
		Token  string `json:"token"`
		Device *struct {
			DeviceID     string `json:"deviceId"`
			RealDeviceID string `json:"realDeviceId"`
			DeviceName   string `json:"deviceName"`
			Key          string `json:"key"`
		} `json:"device"`
	} `json:"data"`
}

func (l *pcLink) readHello() authHello {
	l.t.Helper()
	_ = l.c.SetReadDeadline(time.Now().Add(20 * time.Second))
	_, b, err := l.c.ReadMessage()
	if err != nil {
		l.t.Fatal(err)
	}
	var h authHello
	if err := json.Unmarshal(b, &h); err != nil || h.ServiceID == nil || *h.ServiceID != 0 ||
		h.SrcServiceID == nil || *h.SrcServiceID != 0 || h.Data.Cmd == nil || h.Data.Device == nil {
		l.t.Fatalf("not a manager frame: %s", b)
	}
	return h
}

// discovery mirrors the parts of rfproto buildDiscoveryReply the phone reads.
func (l *pcLink) discovery(paired bool) {
	data := map[string]any{"ver": 3, "cmd": 0, "token": "OK", "connType": 1,
		"device": map[string]any{"deviceId": l.pc.id, "realDeviceId": l.pc.id, "deviceName": "Test PC", "isPaired": paired}}
	if paired {
		data["paired"] = 1
	}
	l.send(0, data)
}

func pair(t *testing.T) (*fakePC, *fakePlatform, *Session, *pcLink, string) {
	t.Helper()
	pc := newFakePC(t)
	p := newFakePlatform()
	id, _ := NewDeviceID()
	s, err := NewSession(p, id, "Test phone")
	if err != nil {
		t.Fatal(err)
	}
	record, err := ParseInvite(pc.invite)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Start(record); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Stop)
	l := pc.accept()
	h := l.readHello()
	if *h.Data.Cmd != 0 || h.Data.Paired != 0 || h.Data.Token != pc.token || h.Data.Device.DeviceID != id ||
		h.Data.Device.RealDeviceID != id || h.Data.Device.Key != "" {
		t.Fatalf("unexpected first-pair hello %+v", h)
	}
	// rfproto may ask for the app list before the phone is trusted; answering
	// would get the phone disconnected, so it must stay silent.
	l.cmd(svcAppList, 2, nil)
	l.discovery(false)
	confirm := l.readHello()
	if *confirm.Data.Cmd != 1 || confirm.Data.Paired != 1 || !validKey(confirm.Data.Device.Key) ||
		confirm.Data.Device.RealDeviceID != id {
		t.Fatalf("unexpected pair-confirm %+v", confirm)
	}
	l.send(0, map[string]any{"ver": 3, "cmd": 1, "device": map[string]any{"deviceId": pc.id, "deviceName": "Test PC",
		"isPaired": true, "key": confirm.Data.Device.Key}})
	p.wait(t, "saved")
	p.wait(t, "state connected Test PC")
	p.mu.Lock()
	saved := p.saved
	p.mu.Unlock()
	var r pcRecord
	if err := json.Unmarshal([]byte(saved), &r); err != nil || !r.Paired || r.Token != "" || r.Key != confirm.Data.Device.Key || r.Name != "Test PC" {
		t.Fatalf("saved record %s: %v", saved, err)
	}
	return pc, p, s, l, saved
}

func TestPairingStatusAndApps(t *testing.T) {
	_, _, _, l, _ := pair(t)
	gotStatus, gotApps := false, false
	for !gotStatus || !gotApps {
		f := l.read()
		if f.SenderID != phoneSenderID || f.DeviceID == "" {
			t.Fatalf("envelope %+v", f)
		}
		switch f.ServiceID {
		case svcStatus:
			// rfproto frontend_assets.go decodes these exact types.
			var st struct {
				Cmd        *int   `json:"cmd"`
				Model      string `json:"model"`
				DeviceName string `json:"deviceName"`
				Battery    *int   `json:"battery"`
				Charging   bool   `json:"isCharging"`
				Wifi       bool   `json:"wifi"`
				Screen     bool   `json:"screen"`
				USB        bool   `json:"usbReady"`
				Version    string `json:"ver"`
			}
			if err := json.Unmarshal(f.Data, &st); err != nil || st.Cmd == nil || *st.Cmd != 1 || st.Battery == nil ||
				*st.Battery != 80 || !st.Charging || !st.Screen || st.Model != "Pixel" || st.DeviceName != "Test phone" {
				t.Fatalf("status %s: %v", f.Data, err)
			}
			gotStatus = true
		case svcAppList:
			var list struct {
				Cmd      int `json:"cmd"`
				AppLimit int `json:"appLimit"`
				Apps     []struct {
					Pkg, Cmp, Name string
					UserID         int `json:"userId"`
				} `json:"apps"`
			}
			if err := json.Unmarshal(f.Data, &list); err != nil || list.Cmd != 1 || list.AppLimit != maxStreams ||
				len(list.Apps) != 1 || list.Apps[0].Name != "Notes" || list.Apps[0].Cmp != "com.example.notes/.Main" {
				t.Fatalf("app list %s: %v", f.Data, err)
			}
			gotApps = true
		default:
			t.Fatalf("unexpected frame %+v", f)
		}
	}
}

// streamLaunch copies rfproto streaming.go; resize embeds it with displayId.
type streamLaunch struct {
	Pkg                  string  `json:"pkg"`
	Cmp                  string  `json:"cmp,omitempty"`
	UserID               int     `json:"userId"`
	ShortcutID           string  `json:"shortcutId,omitempty"`
	InstanceID           int32   `json:"instanceId"`
	Source               int     `json:"source"`
	Port                 int     `json:"port"`
	Width                int     `json:"width"`
	Height               int     `json:"height"`
	PhyWidth             int     `json:"phyWidth"`
	PhyHeight            int     `json:"phyHeight"`
	Align                int     `json:"align"`
	DisplayWidth         int     `json:"displayWidth"`
	DisplayHeight        int     `json:"displayHeight"`
	DisplayScale         float64 `json:"displayScale"`
	DisplayDensity       int     `json:"displayDensity"`
	SupportedMediaFormat int     `json:"supportedMediaFormat"`
	SupportWebRTC        int     `json:"supportWebRTC"`
	SupportCustomDisplay bool    `json:"supportCustomDisplay"`
	VRSupportUnfolded    bool    `json:"vrSupportUnfolded"`
}

type streamResize struct {
	streamLaunch
	DisplayID int `json:"displayId"`
}

// streamInputMessage copies rfproto stream_input.go.
type streamInputData struct {
	DisplayID     int     `json:"displayId"`
	Ver           int     `json:"ver,omitempty"`
	Caps          int     `json:"caps,omitempty"`
	Flags         int     `json:"flags,omitempty"`
	Key           int     `json:"key,omitempty"`
	Down          bool    `json:"down"`
	MetaState     int     `json:"metaState,omitempty"`
	X             int     `json:"x,omitempty"`
	Y             int     `json:"y,omitempty"`
	Text          string  `json:"text,omitempty"`
	Event         int     `json:"event,omitempty"`
	PointerID     int     `json:"pointerId,omitempty"`
	Pressure      float64 `json:"pressure,omitempty"`
	MajorAxisSize float64 `json:"majorAxisSize,omitempty"`
}

type streamInputMessage struct {
	Cmd        int             `json:"cmd"`
	InstanceID int32           `json:"instanceId"`
	MessageID  uint64          `json:"messageId"`
	Data       streamInputData `json:"data"`
}

func launchReq(pkg, cmp string, w, h int) streamLaunch {
	return streamLaunch{Pkg: pkg, Cmp: cmp, InstanceID: 1, Source: 1, Width: w, Height: h, DisplayWidth: w,
		DisplayHeight: h, DisplayScale: 1, DisplayDensity: 160, SupportedMediaFormat: 1, SupportWebRTC: 1}
}

func openedID(t *testing.T, event string) int64 {
	t.Helper()
	var id int64
	if _, err := fmt.Sscanf(event, "open %d", &id); err != nil {
		t.Fatalf("%q: %v", event, err)
	}
	return id
}

// connectVideo answers the phone's offer like rfproto and waits for the
// display to be announced.
func connectVideo(t *testing.T, l *pcLink, s *Session, id int64, pkg string, displayID int) *pcPeer {
	t.Helper()
	s.DisplayReady(id, int32(displayID), 1280, 720)
	offer := decode[streamPhoneData](t, l.readCmd(svcStream, 3))
	if offer.SessionID != id || offer.IsWebRTC != 1 || offer.Pkg != pkg || offer.Width != 1280 || offer.Height != 720 || offer.Error != 0 {
		t.Fatalf("offer %+v", offer)
	}
	peer := newPCPeer(t, "video")
	answer, candidates := peer.answer(t, offer.WebRTCData)
	l.cmd(svcStream, 4, map[string]any{"sessionId": id, "error": 0, "resize": 0, "isWebRTC": 1, "webRTCData": answer})
	for _, c := range candidates {
		l.cmd(svcStream, 20, map[string]any{"sessionId": id, "pkg": pkg, "userId": 0, "type": "candidate", "data": c})
	}
	state := decode[streamPhoneData](t, l.readCmd(svcStream, 8))
	if state.SessionID != id || state.State == nil || *state.State != 1 || state.DisplayID == nil ||
		*state.DisplayID != displayID || state.SupportTouch == nil || !*state.SupportTouch {
		t.Fatalf("state %+v", state)
	}
	return peer
}

func sendFrames(s *Session, id int64, stop chan struct{}) {
	// SPS, PPS and an IDR slice; the content does not need to decode here.
	au := []byte{0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21}
	pts := int64(0)
	for {
		select {
		case <-stop:
			return
		case <-time.After(20 * time.Millisecond):
			s.VideoFrame(id, au, pts)
			pts += 33333
		}
	}
}

func TestDesktopStreamInputResizeAndStop(t *testing.T) {
	_, p, s, l, _ := pair(t)
	l.send(svcDesktop, map[string]any{"ver": "1.0.0", "cmd": 1, "view": 2, "resolution": map[string]int{"width": 1280, "height": 720}, "drawerMode": false})
	req := decode[streamPhoneData](t, l.readCmd(svcStream, 2))
	if req.Pkg != desktopPkg || req.UserID != 0 || req.SessionID != 0 {
		t.Fatalf("desktop request %+v", req)
	}
	l.cmd(svcStream, 1, launchReq(desktopPkg, "", 1280, 720))
	open := p.wait(t, "open ")
	id := openedID(t, open)
	if !strings.HasSuffix(open, " 1280x720 160   0") {
		t.Fatalf("desktop open %q", open)
	}
	peer := connectVideo(t, l, s, id, desktopPkg, 7)
	p.wait(t, fmt.Sprintf("keyframe %d", id))
	stop := make(chan struct{})
	go sendFrames(s, id, stop)
	peer.waitPacket(t, 102)

	// Input, exactly as rfproto encodes it.
	in := func(cmd int, d streamInputData) {
		l.send(svcInput, streamInputMessage{Cmd: cmd, InstanceID: 1, MessageID: 1, Data: d})
	}
	in(1, streamInputData{DisplayID: 7, Ver: 1, Caps: 3})
	in(3, streamInputData{DisplayID: 99, Flags: 4096, Key: 29, Down: true}) // another display: ignored
	in(3, streamInputData{DisplayID: 7, Flags: 4096, Key: 29, Down: true, MetaState: 4097})
	in(3, streamInputData{DisplayID: 7, Flags: 4096, Key: 29})
	in(4, streamInputData{DisplayID: 7, X: 10, Y: 20})
	in(5, streamInputData{DisplayID: 7, Key: 3, Down: true, X: 5000, Y: 1})
	in(5, streamInputData{DisplayID: 7, Key: 4, Down: true, X: 1, Y: 2})
	in(5, streamInputData{DisplayID: 7, Key: 4, X: 1, Y: 2})
	in(7, streamInputData{DisplayID: 7, Text: "hé"})
	in(9, streamInputData{DisplayID: 7, Event: 1, PointerID: 2, X: 3, Y: 4, Pressure: 0.5, MajorAxisSize: 1})
	in(9, streamInputData{DisplayID: 7, PointerID: 2, X: 3, Y: 4})
	for _, want := range []string{
		`{"t":"key","key":29,"down":true,"meta":4097,"x":0,"y":0,"pointer":0}`,
		`{"t":"key","key":29,"x":0,"y":0,"pointer":0}`,
		`{"t":"move","x":10,"y":20,"pointer":0}`,
		`{"t":"button","down":true,"x":1279,"y":1,"button":3,"pointer":0}`,
		`{"t":"wheel","x":1,"y":2,"scroll":-1,"pointer":0}`,
		`{"t":"wheel","x":1,"y":2,"scroll":1,"pointer":0}`,
		`{"t":"text","x":0,"y":0,"text":"hé","pointer":0}`,
		`{"t":"touch","x":3,"y":4,"action":"down","pointer":2,"pressure":0.5}`,
		`{"t":"touch","x":3,"y":4,"action":"up","pointer":2}`,
	} {
		if got := p.wait(t, "input "); got != fmt.Sprintf("input %d %s", id, want) {
			t.Fatalf("got %s\nwant input %d %s", got, id, want)
		}
	}

	// Orientation: rfproto sends cmd 17 with the new raster and displayId.
	l.cmd(svcStream, 17, streamResize{streamLaunch: func() streamLaunch {
		r := launchReq(desktopPkg, "", 1280, 720)
		r.DisplayWidth, r.DisplayHeight, r.SupportCustomDisplay = 720, 1280, true
		return r
	}(), DisplayID: 7})
	if got := p.wait(t, "resize "); got != fmt.Sprintf("resize %d 720x1280 160", id) {
		t.Fatalf("resize %q", got)
	}
	s.DisplayResized(id, 720, 1280)
	notice := decode[streamPhoneData](t, l.readCmd(svcStream, 3))
	if notice.SessionID != id || notice.WebRTCData != "" || notice.Width != 720 || notice.Height != 1280 ||
		notice.DisplayID == nil || *notice.DisplayID != 7 || notice.Error != 0 {
		t.Fatalf("resize notice %+v", notice)
	}
	done := decode[streamPhoneData](t, l.readCmd(svcStream, 26))
	if done.Success == nil || !*done.Success || done.DisplayID == nil || *done.DisplayID != 7 {
		t.Fatalf("resize result %+v", done)
	}
	in(4, streamInputData{DisplayID: 7, X: 700, Y: 1270})
	if got := p.wait(t, "input "); got != fmt.Sprintf(`input %d {"t":"move","x":700,"y":1270,"pointer":0}`, id) {
		t.Fatalf("after resize %s", got)
	}
	// A failed resize is reported as such.
	l.cmd(svcStream, 17, streamResize{streamLaunch: launchReq(desktopPkg, "", 1280, 720), DisplayID: 7})
	p.wait(t, "resize ")
	s.DisplayResizeFailed(id, 305)
	failed := decode[streamPhoneData](t, l.readCmd(svcStream, 26))
	if failed.Success == nil || *failed.Success || failed.Error != 305 {
		t.Fatalf("resize failure %+v", failed)
	}

	// The PC stops the desktop with service-15 cmd 7 and service-1 cmd 5.
	l.cmd(svcStream, 9, nil) // heartbeat
	l.cmd(svcStream, 7, map[string]any{"sessionId": id, "error": 0})
	l.send(svcDesktop, map[string]any{"ver": "1.0.0", "cmd": 5, "drawerMode": false})
	if got := p.wait(t, "close "); got != fmt.Sprintf("close %d", id) {
		t.Fatalf("close %q", got)
	}
	close(stop)
}

func TestAppLaunchFailures(t *testing.T) {
	_, p, s, l, _ := pair(t)
	l.cmd(svcStream, 1, launchReq("com.example.gone", "com.example.gone/.Main", 1280, 720))
	refused := decode[streamPhoneData](t, l.readCmd(svcStream, 3))
	if refused.Error != codeNoApp || refused.Pkg != "com.example.gone" {
		t.Fatalf("unknown app %+v", refused)
	}
	l.cmd(svcStream, 1, launchReq("com.example.notes", "com.example.notes/.Main", 10, 10))
	if refused = decode[streamPhoneData](t, l.readCmd(svcStream, 3)); refused.Error != codeDisabled {
		t.Fatalf("bad size %+v", refused)
	}
	l.cmd(svcStream, 1, launchReq("com.example.notes", "com.example.notes/.Main", 1920, 1080))
	open := p.wait(t, "open ")
	if !strings.HasSuffix(open, " 1920x1080 160 com.example.notes com.example.notes/.Main 0") {
		t.Fatalf("open %q", open)
	}
	id := openedID(t, open)
	s.DisplayFailed(id, 3859, "no encoder")
	ended := decode[streamPhoneData](t, l.readCmd(svcStream, 8))
	if ended.SessionID != id || ended.State == nil || *ended.State != 0 || ended.Error != 3859 ||
		ended.Msg != "no encoder" || ended.Pkg != "com.example.notes" || ended.Cmp != "com.example.notes/.Main" {
		t.Fatalf("ended %+v", ended)
	}
	p.wait(t, fmt.Sprintf("close %d", id))
	// A display that becomes ready after its stream ended is closed again.
	s.DisplayReady(id, 9, 1920, 1080)
	p.wait(t, fmt.Sprintf("close %d", id))

	// The display limit, and replacing an app's display on relaunch.
	var apps []string
	for i := 1; i <= maxStreams+1; i++ {
		apps = append(apps, fmt.Sprintf(`{"pkg":"app%d","cmp":"app%d/.A","name":"App %d","userId":0}`, i, i, i))
	}
	p.set(&p.apps, "["+strings.Join(apps, ",")+"]")
	s.AppsChanged()
	l.readCmd(svcAppList, 1)
	var ids []int64
	for i := 1; i <= maxStreams; i++ {
		l.cmd(svcStream, 1, launchReq(fmt.Sprintf("app%d", i), fmt.Sprintf("app%d/.A", i), 1280, 720))
		ids = append(ids, openedID(t, p.wait(t, "open ")))
	}
	l.cmd(svcStream, 1, launchReq("app5", "app5/.A", 1280, 720))
	if refused = decode[streamPhoneData](t, l.readCmd(svcStream, 3)); refused.Error != codeDisplayBusy || refused.Pkg != "app5" {
		t.Fatalf("over the limit %+v", refused)
	}
	l.cmd(svcStream, 1, launchReq("app1", "app1/.A", 1280, 720))
	if got := p.wait(t, "close "); got != fmt.Sprintf("close %d", ids[0]) {
		t.Fatalf("relaunch closed %q", got)
	}
	if id := openedID(t, p.wait(t, "open ")); id <= ids[len(ids)-1] {
		t.Fatalf("relaunch reused id %d", id)
	}
}

func TestAudio(t *testing.T) {
	_, p, s, l, _ := pair(t)
	request := map[string]any{"instanceId": 1, "requestId": 3, "port": 0, "protocol": 1, "freq": 48000, "channels": 2, "encoding": 16}
	l.cmd(svcAudio, 1, request)
	offer := decode[streamPhoneData](t, l.readCmd(svcAudio, 2))
	if offer.RequestID != 3 || offer.SessionID <= 0 || offer.Protocol != 1 || offer.Error != 0 {
		t.Fatalf("audio offer %+v", offer)
	}
	p.wait(t, "startaudio")
	peer := newPCPeer(t, "audio")
	answer, candidates := peer.answer(t, offer.ProtocolData)
	l.cmd(svcAudio, 3, map[string]any{"sessionId": offer.SessionID, "error": 0, "protocol": 1, "protocolData": answer})
	for _, c := range candidates {
		l.cmd(svcAudio, 8, map[string]any{"sessionId": offer.SessionID, "userId": 0, "type": "candidate", "data": c})
	}
	state := decode[streamPhoneData](t, l.readCmd(svcAudio, 4))
	if state.SessionID != offer.SessionID || state.State == nil || *state.State != 1 {
		t.Fatalf("audio state %+v", state)
	}
	stop := make(chan struct{})
	var sent atomic.Int64
	go func() {
		packet := []byte{0xf8, 0xff, 0xfe} // CELT FB 20 ms
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				s.AudioPacket(packet)
				sent.Add(1)
			}
		}
	}()
	peer.waitPacket(t, 111)
	close(stop)
	l.cmd(svcAudio, 5, map[string]any{"sessionId": offer.SessionID, "requestId": 3})
	p.wait(t, "stopaudio")

	// Capture failure after the offer reports the session stopped.
	l.cmd(svcAudio, 1, map[string]any{"requestId": 4, "protocol": 1})
	offer = decode[streamPhoneData](t, l.readCmd(svcAudio, 2))
	p.wait(t, "startaudio")
	s.AudioFailed("denied")
	state = decode[streamPhoneData](t, l.readCmd(svcAudio, 4))
	if state.SessionID != offer.SessionID || state.State == nil || *state.State != 0 {
		t.Fatalf("audio failure %+v", state)
	}
	p.wait(t, "stopaudio")

	// Unavailable audio is refused with an error the PC shows.
	p.set(&p.audio, "Android 12 or later is required")
	l.cmd(svcAudio, 1, map[string]any{"requestId": 5, "protocol": 1})
	refused := decode[streamPhoneData](t, l.readCmd(svcAudio, 2))
	if refused.RequestID != 5 || refused.Error != codeDisabled || refused.Msg != "Android 12 or later is required" {
		t.Fatalf("refusal %+v", refused)
	}
}

func TestReconnectWithSavedPairing(t *testing.T) {
	pc, p, s, l, saved := pair(t)
	s.Stop()
	p.wait(t, "state stopped")
	_ = l.c.Close()

	id := s.deviceID
	s2, _ := NewSession(p, id, "Test phone")
	if err := s2.Start(saved); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s2.Stop)
	var r pcRecord
	_ = json.Unmarshal([]byte(saved), &r)
	l = pc.accept()
	h := l.readHello()
	if *h.Data.Cmd != 0 || h.Data.Paired != 1 || h.Data.Token != "" || h.Data.Device.Key != r.Key || h.Data.Device.RealDeviceID != id {
		t.Fatalf("reconnect hello %+v", h)
	}
	l.discovery(true)
	p.wait(t, "state connected")
	// A dropped connection is retried.
	_ = l.c.Close()
	p.wait(t, "state retrying")
	l = pc.accept()
	l.readHello()
	// The PC forgot the phone: it closes with 3123 and the phone gives up.
	_ = l.c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(3123, "verify failure"), time.Now().Add(time.Second))
	if got := p.wait(t, "state rejected"); !strings.Contains(got, "no longer trusts") {
		t.Fatalf("got %q", got)
	}
	p.wait(t, "state stopped")
}

func TestPairRejected(t *testing.T) {
	pc := newFakePC(t)
	p := newFakePlatform()
	id, _ := NewDeviceID()
	s, _ := NewSession(p, id, "Test phone")
	record, _ := ParseInvite(pc.invite)
	if err := s.Start(record); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Stop)
	l := pc.accept()
	l.readHello()
	l.discovery(false)
	l.readHello()
	l.send(0, map[string]any{"ver": 3, "cmd": 2, "device": map[string]any{"deviceId": pc.id}})
	if got := p.wait(t, "state rejected"); !strings.Contains(got, "refused the pairing code") {
		t.Fatalf("got %q", got)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.saved != "" {
		t.Fatal("a rejected pairing was saved")
	}
}

func TestWrongCertificateIsRefused(t *testing.T) {
	pc := newFakePC(t)
	p := newFakePlatform()
	id, _ := NewDeviceID()
	s, _ := NewSession(p, id, "Test phone")
	record, _ := ParseInvite(pc.invite)
	var r pcRecord
	_ = json.Unmarshal([]byte(record), &r)
	r.FP = testFP
	b, _ := json.Marshal(r)
	if err := s.Start(string(b)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Stop)
	got := p.wait(t, "state retrying")
	if !strings.Contains(got, "does not match its pairing code") {
		t.Fatalf("got %q", got)
	}
	select {
	case <-pc.conns:
		t.Fatal("a WebSocket was opened to an unpinned certificate")
	default:
	}
}
