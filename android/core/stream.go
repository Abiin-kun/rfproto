package rfphone

import (
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// Error codes the PC understands (rfproto streamFailure).
const (
	codeGeneric     = 1    // no specific code; the message explains
	codeDisabled    = 305  // capability unavailable on this phone
	codeDisplayBusy = 3858 // display already in use / too many displays
	codeNoApp       = 3860 // app is not installed or not launchable
)

const desktopPkg = "desktop"

// videoStream is one virtual display streamed to the PC. Its fields are
// guarded by conn.mu, except the frame timing fields, guarded by frameMu.
type videoStream struct {
	id        int64 // the wire sessionId
	app       appEntry
	dpi       int
	width     int
	height    int
	displayID int // -1 until the display exists
	peer      *peer
	offered   bool
	announced bool // cmd 8 state 1 sent
	resizing  bool
	lastKey   time.Time

	frameMu sync.Mutex
	lastPTS int64
	havePTS bool
}

// audioStream is the phone-audio WebRTC session. Guarded by conn.mu.
type audioStream struct {
	id        int64
	requestID int32
	peer      *peer
	started   bool // Platform.StartAudio called
	announced bool
}

func (c *conn) ref(st *videoStream) phoneData {
	return phoneData{SessionID: st.id, Pkg: st.app.Pkg, Cmp: st.app.Cmp, UserID: st.app.UserID}
}

func (c *conn) sendStream(cmd int, d phoneData) {
	c.send(svcStream, outCommand{Ver: "1", Cmd: cmd, Data: d})
}

func (c *conn) sendAudio(cmd int, d phoneData) {
	c.send(svcAudio, outCommand{Ver: "1", Cmd: cmd, Data: d})
}

// ---- service 15 ----

func (c *conn) onStream(raw json.RawMessage) {
	var cmd command
	if json.Unmarshal(raw, &cmd) != nil || cmd.Cmd == nil {
		return
	}
	switch *cmd.Cmd {
	case 1, 17:
		var req launchRequest
		if json.Unmarshal(cmd.Data, &req) != nil {
			return
		}
		if *cmd.Cmd == 1 {
			c.launch(req)
		} else {
			c.resize(req)
		}
	case 4, 7, 20:
		var ref sessionRef
		if json.Unmarshal(cmd.Data, &ref) != nil {
			return
		}
		switch *cmd.Cmd {
		case 4:
			c.videoAnswer(ref)
		case 7:
			c.stopStream(func(st *videoStream) bool { return st.id == ref.SessionID })
		case 20:
			c.videoCandidate(ref)
		}
	}
	// cmd 9 is the PC's heartbeat and needs no reply.
}

// validSize reports whether a display raster is one this phone will create.
func validSize(w, h int) bool { return w >= 160 && h >= 160 && w <= 4096 && h <= 4096 }

func validDPI(dpi int) int {
	if dpi < 72 || dpi > 640 {
		return 160
	}
	return dpi
}

func (c *conn) launch(req launchRequest) {
	if req.Pkg == "" {
		return
	}
	app := appEntry{Pkg: req.Pkg, Cmp: req.Cmp, UserID: req.UserID}
	desktop := req.Pkg == desktopPkg
	if desktop {
		app.Cmp, app.UserID = "", 0
	}
	fail := func(code int, msg string) {
		c.s.logf("[stream] launch of %s refused: %s", app.Pkg, msg)
		c.sendStream(3, phoneData{Pkg: req.Pkg, Cmp: req.Cmp, UserID: req.UserID, Error: code, Msg: msg})
	}
	if req.ShortcutID != "" {
		fail(codeDisabled, "shortcuts are not supported")
		return
	}
	if !desktop {
		if !c.inCatalog(app) {
			// The app may have been installed or removed since the last list.
			c.sendAppList()
			if !c.inCatalog(app) {
				fail(codeNoApp, "the app is not installed or cannot be launched")
				return
			}
		}
	}
	w, h := req.DisplayWidth, req.DisplayHeight
	if w <= 0 || h <= 0 {
		w, h = req.Width, req.Height
	}
	if !validSize(w, h) {
		fail(codeDisabled, fmt.Sprintf("unsupported display size %dx%d", w, h))
		return
	}
	st := &videoStream{id: nextID(), app: app, dpi: validDPI(req.DisplayDensity), width: w, height: h, displayID: -1}
	c.mu.Lock()
	var old *videoStream
	for id, s := range c.streams {
		if s.app.key() == app.key() {
			// The PC forgot this app's earlier display (it relaunches only
			// after a failure or stop); replace it without notifying.
			old = s
			delete(c.streams, id)
		}
	}
	if len(c.streams) >= maxStreams {
		c.mu.Unlock()
		if old != nil {
			c.release(old)
		}
		fail(codeDisplayBusy, "too many displays are open")
		return
	}
	c.streams[st.id] = st
	c.mu.Unlock()
	if old != nil {
		c.release(old)
	}
	pkg := app.Pkg
	if desktop {
		pkg = ""
	}
	c.s.logf("[stream] session %d: opening %dx%d@%d for %s", st.id, w, h, st.dpi, app.Pkg)
	c.s.p.OpenDisplay(st.id, int32(w), int32(h), int32(st.dpi), pkg, app.Cmp, int32(app.UserID))
}

// release closes the stream's media and display. The stream must already be
// removed from c.streams; the PC is not notified.
func (c *conn) release(st *videoStream) {
	c.mu.Lock()
	p := st.peer
	c.mu.Unlock()
	if p != nil {
		p.close()
	}
	c.s.p.CloseDisplay(st.id)
}

// stopStream releases, without notifying the PC, every stream match selects.
func (c *conn) stopStream(match func(*videoStream) bool) {
	var gone []*videoStream
	c.mu.Lock()
	for id, st := range c.streams {
		if match(st) {
			gone = append(gone, st)
			delete(c.streams, id)
		}
	}
	c.mu.Unlock()
	for _, st := range gone {
		c.s.logf("[stream] session %d: stopped by the PC", st.id)
		c.release(st)
	}
}

func (c *conn) displayReady(id int64, displayID, w, h int) {
	c.mu.Lock()
	st := c.streams[id]
	if st == nil || st.displayID >= 0 || displayID < 0 {
		c.mu.Unlock()
		if st == nil {
			// Stopped while the display was being created.
			c.s.p.CloseDisplay(id)
		}
		return
	}
	if w > 0 && h > 0 {
		st.width, st.height = w, h
	}
	st.displayID = displayID
	c.mu.Unlock()
	c.s.logf("[stream] session %d: display %d ready", id, displayID)
	go c.offerVideo(st)
}

func (c *conn) current(st *videoStream) bool {
	return c.streams[st.id] == st
}

func (c *conn) offerVideo(st *videoStream) {
	p, err := newPeer(true, func(state webrtc.PeerConnectionState) { c.videoState(st, state) }, func() { c.keyFrame(st) })
	if err != nil {
		c.displayEnded(st.id, codeGeneric, "WebRTC setup failed: "+err.Error())
		return
	}
	c.mu.Lock()
	if !c.current(st) {
		c.mu.Unlock()
		p.close()
		return
	}
	st.peer = p
	c.mu.Unlock()
	offer, err := p.offer()
	if err != nil {
		c.displayEnded(st.id, codeGeneric, "WebRTC offer failed: "+err.Error())
		return
	}
	c.mu.Lock()
	if !c.current(st) {
		c.mu.Unlock()
		return
	}
	st.offered = true
	d := c.ref(st)
	d.Width, d.Height, d.IsWebRTC, d.WebRTCData = st.width, st.height, 1, offer
	c.mu.Unlock()
	c.sendStream(3, d)
}

func (c *conn) videoState(st *videoStream, state webrtc.PeerConnectionState) {
	switch state {
	case webrtc.PeerConnectionStateConnected:
		c.mu.Lock()
		if !c.current(st) || st.announced {
			c.mu.Unlock()
			return
		}
		st.announced = true
		d := c.ref(st)
		d.DisplayID, d.State, d.SupportTouch = intp(st.displayID), intp(1), boolp(true)
		c.mu.Unlock()
		c.s.logf("[stream] session %d: streaming", st.id)
		c.sendStream(8, d)
		c.s.p.RequestKeyFrame(st.id)
	case webrtc.PeerConnectionStateFailed:
		c.displayEnded(st.id, codeGeneric, "the WebRTC connection to the PC failed")
	}
}

func (c *conn) keyFrame(st *videoStream) {
	c.mu.Lock()
	if !c.current(st) || time.Since(st.lastKey) < 300*time.Millisecond {
		c.mu.Unlock()
		return
	}
	st.lastKey = time.Now()
	c.mu.Unlock()
	c.s.p.RequestKeyFrame(st.id)
}

func (c *conn) videoAnswer(ref sessionRef) {
	if ref.WebRTCData == "" {
		// A resize acknowledgement ({sessionId, resize:1}) needs no action.
		return
	}
	c.mu.Lock()
	st := c.streams[ref.SessionID]
	var p *peer
	if st != nil {
		p = st.peer
	}
	c.mu.Unlock()
	if p == nil {
		return
	}
	if err := p.setAnswer(ref.WebRTCData); err != nil {
		c.displayEnded(st.id, codeGeneric, "the PC's WebRTC answer was not usable: "+err.Error())
	}
}

func (c *conn) videoCandidate(ref sessionRef) {
	if ref.Type != "candidate" || ref.Data == "" {
		return
	}
	c.mu.Lock()
	st := c.streams[ref.SessionID]
	var p *peer
	if st != nil {
		p = st.peer
	}
	c.mu.Unlock()
	if p == nil {
		return
	}
	if err := p.addCandidate(ref.Data); err != nil {
		c.s.logf("[stream] session %d: ICE candidate ignored: %v", st.id, err)
	}
}

// displayEnded removes a stream the phone ended and tells the PC why. code 0
// with an empty message is a normal close.
func (c *conn) displayEnded(id int64, code int, msg string) {
	c.mu.Lock()
	st := c.streams[id]
	if st != nil {
		delete(c.streams, id)
	}
	c.mu.Unlock()
	if st == nil {
		return
	}
	if code < 0 || (code == 0 && msg != "") {
		code = codeGeneric
	}
	c.s.logf("[stream] session %d: ended (code %d) %s", id, code, msg)
	c.release(st)
	d := c.ref(st)
	d.State, d.Error, d.Msg = intp(0), code, msg
	c.sendStream(8, d)
}

func (c *conn) resize(req launchRequest) {
	if req.DisplayID == nil {
		return
	}
	displayID := *req.DisplayID
	result := func(ok bool, code int) {
		c.sendStream(26, phoneData{DisplayID: intp(displayID), Success: boolp(ok), Error: code, UserID: req.UserID})
	}
	c.mu.Lock()
	var st *videoStream
	for _, s := range c.streams {
		if s.displayID >= 0 && s.displayID == displayID {
			st = s
			break
		}
	}
	if st == nil || !st.announced || st.resizing {
		c.mu.Unlock()
		result(false, codeDisplayBusy)
		return
	}
	w, h := req.DisplayWidth, req.DisplayHeight
	if !validSize(w, h) {
		c.mu.Unlock()
		result(false, codeDisabled)
		return
	}
	if req.DisplayDensity > 0 {
		st.dpi = validDPI(req.DisplayDensity)
	}
	same := w == st.width && h == st.height
	st.resizing = !same
	id, dpi := st.id, st.dpi
	c.mu.Unlock()
	if same {
		c.displayResized(id, w, h)
		return
	}
	c.s.logf("[stream] session %d: resizing to %dx%d", id, w, h)
	c.s.p.ResizeDisplay(id, int32(w), int32(h), int32(dpi))
}

func (c *conn) displayResized(id int64, w, h int) {
	c.mu.Lock()
	st := c.streams[id]
	if st == nil || !validSize(w, h) {
		c.mu.Unlock()
		return
	}
	st.resizing = false
	st.width, st.height = w, h
	d := c.ref(st)
	d.Width, d.Height, d.DisplayID = w, h, intp(st.displayID)
	result := phoneData{SessionID: st.id, Pkg: st.app.Pkg, Cmp: st.app.Cmp, UserID: st.app.UserID,
		DisplayID: intp(st.displayID), Success: boolp(true)}
	c.mu.Unlock()
	// The resize notice (cmd 3 without an offer) updates the PC's raster;
	// cmd 26 completes the orientation request.
	c.sendStream(3, d)
	c.sendStream(26, result)
	c.s.p.RequestKeyFrame(id)
}

func (c *conn) displayResizeFailed(id int64, code int) {
	c.mu.Lock()
	st := c.streams[id]
	if st == nil {
		c.mu.Unlock()
		return
	}
	st.resizing = false
	result := phoneData{SessionID: st.id, Pkg: st.app.Pkg, Cmp: st.app.Cmp, UserID: st.app.UserID,
		DisplayID: intp(st.displayID), Success: boolp(false), Error: code}
	c.mu.Unlock()
	if code <= 0 {
		result.Error = codeGeneric
	}
	c.sendStream(26, result)
}

func (c *conn) videoFrame(id int64, data []byte, ptsUs int64) {
	c.mu.Lock()
	st := c.streams[id]
	var p *peer
	if st != nil {
		p = st.peer
	}
	c.mu.Unlock()
	if p == nil || len(data) == 0 {
		return
	}
	st.frameMu.Lock()
	defer st.frameMu.Unlock()
	// Pion stamps a sample with the running total of earlier durations, so
	// each frame carries the interval since the previous one. Intervals are
	// clamped so timestamps always advance and a stall cannot jump far.
	d := 33 * time.Millisecond
	if st.havePTS {
		d = time.Duration(ptsUs-st.lastPTS) * time.Microsecond
		d = min(max(d, time.Millisecond), time.Second)
	}
	st.lastPTS, st.havePTS = ptsUs, true
	_ = p.write(data, d)
}

// ---- service 1 (mobile desktop) ----

func (c *conn) onDesktop(raw json.RawMessage) {
	var req desktopRequest
	if json.Unmarshal(raw, &req) != nil || req.Cmd == nil {
		return
	}
	switch *req.Cmd {
	case 1:
		// Without a resolution this only acknowledges a phone-initiated
		// request, which this phone never makes.
		if req.Resolution == nil {
			return
		}
		// Ask the PC to open its video session for the desktop; it answers
		// with a service-15 launch carrying the raster to create.
		c.sendStream(2, phoneData{Pkg: desktopPkg, Width: req.Resolution.Width, Height: req.Resolution.Height})
	case 5:
		c.stopStream(func(st *videoStream) bool { return st.app.Pkg == desktopPkg })
	}
}

// ---- service 16 (input) ----

// inputEvent is the normalized event handed to Platform.Input. Coordinates
// are in the display raster; key codes and meta state are Android values.
type inputEvent struct {
	T        string  `json:"t"` // key, move, button, wheel, text, touch
	Key      int     `json:"key,omitempty"`
	Down     bool    `json:"down,omitempty"`
	Meta     int     `json:"meta,omitempty"`
	X        int     `json:"x"`
	Y        int     `json:"y"`
	Button   int     `json:"button,omitempty"` // 1 primary, 2 middle, 3 secondary
	Scroll   int     `json:"scroll,omitempty"` // +1 up, -1 down
	Text     string  `json:"text,omitempty"`
	Action   string  `json:"action,omitempty"` // down, move, up, cancel
	Pointer  int     `json:"pointer"`
	Pressure float64 `json:"pressure,omitempty"`
}

var touchActions = [...]string{0: "up", 1: "down", 2: "move", 3: "cancel"}

func (c *conn) onInput(raw json.RawMessage) {
	var m inputMessage
	if json.Unmarshal(raw, &m) != nil || m.Cmd == nil || m.Data.DisplayID == nil {
		return
	}
	c.mu.Lock()
	var st *videoStream
	for _, s := range c.streams {
		if s.announced && s.displayID == *m.Data.DisplayID {
			st = s
			break
		}
	}
	if st == nil {
		c.mu.Unlock()
		return
	}
	id, w, h := st.id, st.width, st.height
	c.mu.Unlock()
	in := m.Data
	ev := inputEvent{X: min(max(in.X, 0), w-1), Y: min(max(in.Y, 0), h-1)}
	switch *m.Cmd {
	case 3:
		if in.Key < 1 || in.Key > 32767 {
			return
		}
		ev.T, ev.Key, ev.Down, ev.Meta, ev.X, ev.Y = "key", in.Key, in.Down, in.MetaState, 0, 0
	case 4:
		ev.T = "move"
	case 5:
		switch {
		case in.Key >= 1 && in.Key <= 3:
			ev.T, ev.Button, ev.Down = "button", in.Key, in.Down
		case in.Key == 4:
			// rfproto sends down=true for scrolling toward the user.
			ev.T, ev.Scroll = "wheel", 1
			if in.Down {
				ev.Scroll = -1
			}
		default:
			return
		}
	case 7:
		if in.Text == "" || len(in.Text) > 65536 {
			return
		}
		ev.T, ev.Text, ev.X, ev.Y = "text", in.Text, 0, 0
	case 9:
		if in.Event < 0 || in.Event > 3 || in.PointerID < 0 || in.PointerID > 31 {
			return
		}
		ev.T, ev.Action, ev.Pointer = "touch", touchActions[in.Event], in.PointerID
		ev.Pressure = min(max(in.Pressure, 0), 1)
	default:
		// cmd 1 announces the PC's input devices; nothing to set up here.
		return
	}
	b, err := json.Marshal(ev)
	if err != nil {
		return
	}
	c.s.p.Input(id, string(b))
}

// ---- service 21 (phone audio) ----

func (c *conn) onAudio(raw json.RawMessage) {
	var cmd command
	if json.Unmarshal(raw, &cmd) != nil || cmd.Cmd == nil {
		return
	}
	var ref sessionRef
	if json.Unmarshal(cmd.Data, &ref) != nil {
		return
	}
	switch *cmd.Cmd {
	case 1:
		c.startAudio(ref)
	case 3:
		c.mu.Lock()
		a := c.audio
		var p *peer
		if a != nil && a.id == ref.SessionID {
			p = a.peer
		}
		c.mu.Unlock()
		if p != nil && ref.ProtocolData != "" {
			if err := p.setAnswer(ref.ProtocolData); err != nil {
				c.s.logf("[audio] answer rejected: %v", err)
				c.failAudio(a, "the PC's audio answer was not usable")
			}
		}
	case 5:
		c.mu.Lock()
		a := c.audio
		c.mu.Unlock()
		if a != nil && (a.id == ref.SessionID || (ref.SessionID == 0 && a.requestID == ref.RequestID)) {
			c.s.logf("[audio] stopped by the PC")
			c.endAudio(a)
		}
	case 8:
		c.mu.Lock()
		a := c.audio
		var p *peer
		if a != nil && a.id == ref.SessionID {
			p = a.peer
		}
		c.mu.Unlock()
		if p != nil && ref.Type == "candidate" && ref.Data != "" {
			if err := p.addCandidate(ref.Data); err != nil {
				c.s.logf("[audio] ICE candidate ignored: %v", err)
			}
		}
	}
	// cmd 2 from the PC answers a microphone request, which this phone never
	// makes.
}

func (c *conn) startAudio(req sessionRef) {
	refuse := func(code int, msg string) {
		c.s.logf("[audio] request refused: %s", msg)
		c.sendAudio(2, phoneData{RequestID: req.RequestID, Error: code, Msg: msg})
	}
	if req.Protocol != 1 {
		refuse(codeDisabled, "only WebRTC audio is supported")
		return
	}
	if reason := c.s.p.AudioUnavailable(); reason != "" {
		refuse(codeDisabled, reason)
		return
	}
	c.mu.Lock()
	old := c.audio
	c.mu.Unlock()
	if old != nil {
		c.endAudio(old)
	}
	a := &audioStream{id: nextID(), requestID: req.RequestID}
	c.mu.Lock()
	c.audio = a
	c.mu.Unlock()
	go c.offerAudio(a)
}

func (c *conn) offerAudio(a *audioStream) {
	p, err := newPeer(false, func(state webrtc.PeerConnectionState) { c.audioState(a, state) }, nil)
	if err != nil {
		c.abandonAudio(a, "WebRTC setup failed: "+err.Error())
		return
	}
	c.mu.Lock()
	if c.audio != a {
		c.mu.Unlock()
		p.close()
		return
	}
	a.peer = p
	c.mu.Unlock()
	offer, err := p.offer()
	if err != nil {
		c.abandonAudio(a, "WebRTC offer failed: "+err.Error())
		return
	}
	c.audioMu.Lock()
	defer c.audioMu.Unlock()
	c.mu.Lock()
	ok := c.audio == a
	a.started = ok
	c.mu.Unlock()
	if !ok {
		return
	}
	c.sendAudio(2, phoneData{RequestID: a.requestID, SessionID: a.id, Protocol: 1, ProtocolData: offer})
	c.s.p.StartAudio()
}

// abandonAudio fails an audio request before its offer was sent.
func (c *conn) abandonAudio(a *audioStream, msg string) {
	if c.endAudio(a) {
		c.s.logf("[audio] %s", msg)
		c.sendAudio(2, phoneData{RequestID: a.requestID, Error: codeGeneric, Msg: msg})
	}
}

// failAudio ends an offered audio session and reports it stopped.
func (c *conn) failAudio(a *audioStream, msg string) {
	if c.endAudio(a) {
		c.s.logf("[audio] %s", msg)
		c.sendAudio(4, phoneData{SessionID: a.id, State: intp(0), Error: codeGeneric, Msg: msg})
	}
}

// endAudio releases a if it is still the current audio session and reports
// whether it was.
func (c *conn) endAudio(a *audioStream) bool {
	c.audioMu.Lock()
	defer c.audioMu.Unlock()
	c.mu.Lock()
	if c.audio != a {
		c.mu.Unlock()
		return false
	}
	c.audio = nil
	p, started := a.peer, a.started
	c.mu.Unlock()
	if p != nil {
		p.close()
	}
	if started {
		c.s.p.StopAudio()
	}
	return true
}

func (c *conn) audioState(a *audioStream, state webrtc.PeerConnectionState) {
	switch state {
	case webrtc.PeerConnectionStateConnected:
		c.mu.Lock()
		send := c.audio == a && !a.announced
		a.announced = a.announced || send
		c.mu.Unlock()
		if send {
			c.s.logf("[audio] streaming")
			c.sendAudio(4, phoneData{SessionID: a.id, State: intp(1)})
		}
	case webrtc.PeerConnectionStateFailed:
		c.failAudio(a, "the WebRTC audio connection to the PC failed")
	}
}

func (c *conn) audioPacket(data []byte) {
	c.mu.Lock()
	var p *peer
	if c.audio != nil {
		p = c.audio.peer
	}
	c.mu.Unlock()
	if p == nil {
		return
	}
	if d := opusDuration(data); d > 0 {
		_ = p.write(data, d)
	}
}

// audioFailed handles a capture failure reported by the platform. It may be
// called from inside StartAudio, so the work is done on another goroutine.
func (c *conn) audioFailed(msg string) {
	c.mu.Lock()
	a := c.audio
	c.mu.Unlock()
	if a != nil {
		go c.failAudio(a, "phone audio capture stopped: "+msg)
	}
}
