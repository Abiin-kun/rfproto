package rfphone

import (
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// maxStreams is the number of virtual displays offered to the PC at once
// (published as the app list's appLimit and enforced on launch).
const maxStreams = 4

// verifyFailure is the WebSocket close code rfproto uses to refuse a phone.
const verifyFailure = 3123

// conn is one authenticated WebSocket connection to the PC and everything
// streamed over it. All of it ends with the connection.
type conn struct {
	s         *Session
	ws        *websocket.Conn
	out       chan []byte
	closed    chan struct{}
	closeOnce sync.Once
	msgID     atomic.Int64

	// audioMu orders Platform.StartAudio and StopAudio calls.
	audioMu sync.Mutex

	mu      sync.Mutex
	trusted bool
	streams map[int64]*videoStream
	audio   *audioStream
	catalog map[string]appEntry
}

func newConn(s *Session, ws *websocket.Conn) *conn {
	c := &conn{s: s, ws: ws, out: make(chan []byte, 512), closed: make(chan struct{}),
		streams: make(map[int64]*videoStream), catalog: make(map[string]appEntry)}
	go c.writer()
	return c
}

func (c *conn) shutdown() {
	c.closeOnce.Do(func() {
		close(c.closed)
		// WriteControl may run concurrently with the writer goroutine.
		_ = c.ws.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
		_ = c.ws.Close()
	})
}

// writer is the only goroutine that writes data frames; it also keeps the
// link alive with pings, which rfproto's WebSocket server answers.
func (c *conn) writer() {
	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-c.closed:
			return
		case b := <-c.out:
			_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.ws.WriteMessage(websocket.TextMessage, b); err != nil {
				c.s.logf("[conn] write failed: %v", err)
				c.shutdown()
				return
			}
		case <-ping.C:
			if err := c.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
				c.shutdown()
				return
			}
		}
	}
}

func (c *conn) send(service int, data any) {
	b, err := json.Marshal(outEnvelope{DeviceID: c.s.deviceID, SrcServiceID: service, ServiceID: service,
		MsgID: c.msgID.Add(1), SenderID: phoneSenderID, Data: data})
	if err != nil {
		c.s.logf("[conn] encoding service %d: %v", service, err)
		return
	}
	select {
	case <-c.closed:
	case c.out <- b:
	default:
		c.s.logf("[conn] outbound queue is full; reconnecting")
		c.shutdown()
	}
}

func (c *conn) read() ([]byte, error) {
	for {
		mt, msg, err := c.ws.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) && ce.Code == verifyFailure {
				return nil, errRejected
			}
			return nil, err
		}
		if mt == websocket.TextMessage {
			return msg, nil
		}
	}
}

// serve runs the pairing handshake and then the receive loop.
func (c *conn) serve(r pcRecord) error {
	defer c.cleanup()
	defer c.shutdown()
	c.ws.SetReadLimit(8 << 20)
	c.ws.SetPongHandler(func(string) error {
		return c.ws.SetReadDeadline(time.Now().Add(45 * time.Second))
	})

	me := &mgrDevice{DeviceID: c.s.deviceID, RealDeviceID: c.s.deviceID, DeviceName: c.s.name}
	hello := mgrOut{Ver: 3, Cmd: 0, Device: me}
	if r.Paired {
		hello.Paired, me.Key, me.IsPaired = 1, r.Key, true
	} else {
		hello.Token = r.Token
	}
	c.send(svcManager, hello)

	// rfproto closes an unauthenticated connection after 15 seconds.
	_ = c.ws.SetReadDeadline(time.Now().Add(20 * time.Second))
	confirmed := false
	pcName := r.Name
	for {
		msg, err := c.read()
		if err != nil {
			return err
		}
		var env inEnvelope
		if json.Unmarshal(msg, &env) != nil || env.ServiceID == nil || *env.ServiceID != svcManager {
			// Anything else (for example an early app-list request) must
			// not be answered before the PC trusts this phone: rfproto
			// drops a connection that sends feature frames too early.
			continue
		}
		var m mgrIn
		if json.Unmarshal(env.Data, &m) != nil || m.Cmd == nil {
			continue
		}
		if m.Device != nil && m.Device.DeviceName != "" {
			pcName = m.Device.DeviceName
		}
		if m.Device != nil && m.Device.DeviceID != "" && m.Device.DeviceID != r.DeviceID {
			return errors.New("the PC identity does not match its pairing code")
		}
		switch {
		case *m.Cmd == 0 && !confirmed && r.Paired:
			if m.Paired != 1 {
				return errRejected
			}
			if pcName != r.Name {
				c.s.savePairing(pcName)
			}
			return c.loop(pcName)
		case *m.Cmd == 0 && !confirmed:
			// First pairing: confirm with the shared key the PC stores.
			c.send(svcManager, mgrOut{Ver: 3, Cmd: 1, Paired: 1, Device: &mgrDevice{
				DeviceID: c.s.deviceID, RealDeviceID: c.s.deviceID, DeviceName: c.s.name, Key: r.Key, IsPaired: true}})
			confirmed = true
		case *m.Cmd == 1 && confirmed:
			c.s.savePairing(pcName)
			return c.loop(pcName)
		case *m.Cmd == 2 && confirmed:
			return errRejected
		}
	}
}

func (c *conn) loop(pcName string) error {
	c.mu.Lock()
	c.trusted = true
	c.mu.Unlock()
	c.s.p.StateChanged(StateConnected, pcName)
	c.sendStatus()
	c.sendAppList()
	for {
		_ = c.ws.SetReadDeadline(time.Now().Add(45 * time.Second))
		msg, err := c.read()
		if err != nil {
			return err
		}
		c.dispatch(msg)
	}
}

func (c *conn) dispatch(msg []byte) {
	var env inEnvelope
	if json.Unmarshal(msg, &env) != nil || env.ServiceID == nil {
		return
	}
	switch *env.ServiceID {
	case svcStream:
		c.onStream(env.Data)
	case svcDesktop:
		c.onDesktop(env.Data)
	case svcInput:
		c.onInput(env.Data)
	case svcAppList:
		c.onAppList(env.Data)
	case svcAudio:
		c.onAudio(env.Data)
	}
}

// cleanup releases every display and audio capture of this connection.
func (c *conn) cleanup() {
	c.mu.Lock()
	streams, audio := c.streams, c.audio
	c.streams, c.trusted = make(map[int64]*videoStream), false
	c.mu.Unlock()
	for _, st := range streams {
		c.release(st)
	}
	if audio != nil {
		c.endAudio(audio)
	}
}

func (c *conn) isTrusted() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.trusted
}

// ---- app list (service 17) ----

func (c *conn) loadCatalog() []appEntry {
	var raw []appEntry
	if err := json.Unmarshal([]byte(c.s.p.Apps()), &raw); err != nil {
		c.s.logf("[apps] invalid app list from the platform: %v", err)
	}
	apps := make([]appEntry, 0, len(raw))
	catalog := make(map[string]appEntry, len(raw))
	for _, a := range raw {
		if a.Pkg == "" || a.Cmp == "" || a.Pkg == "desktop" || a.ShortcutID != "" {
			continue
		}
		if a.Name == "" {
			a.Name = a.Pkg
		}
		if _, dup := catalog[a.key()]; dup {
			continue
		}
		catalog[a.key()] = a
		apps = append(apps, a)
	}
	c.mu.Lock()
	c.catalog = catalog
	c.mu.Unlock()
	return apps
}

func (c *conn) sendAppList() {
	if !c.isTrusted() {
		return
	}
	c.send(svcAppList, appListReply{Ver: "1", Cmd: 1, Apps: c.loadCatalog(), AppLimit: maxStreams})
}

func (c *conn) onAppList(raw json.RawMessage) {
	var cmd command
	if json.Unmarshal(raw, &cmd) == nil && cmd.Cmd != nil && *cmd.Cmd == 2 {
		c.sendAppList()
	}
}

func (c *conn) inCatalog(a appEntry) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.catalog[a.key()]
	return ok
}

// ---- status (service 25) ----

func (c *conn) sendStatus() {
	if !c.isTrusted() {
		return
	}
	var st phoneStatus
	if err := json.Unmarshal([]byte(c.s.p.Status()), &st); err != nil {
		c.s.logf("[status] invalid status from the platform: %v", err)
	}
	st.Cmd, st.Ver = 1, "1"
	if st.DeviceName == "" {
		st.DeviceName = c.s.name
	}
	if st.Model == "" {
		st.Model = st.DeviceName
	}
	c.send(svcStatus, st)
}
