// Package rfphone is the phone side of the protocol rfproto speaks: it pairs
// with an rfproto PC, publishes the phone's apps, and streams virtual displays
// and audio to it over WebRTC. Capture, encoding and input injection are done
// by the Android app through the Platform interface.
package rfphone

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/wlynxg/anet"
)

// Platform is implemented by the Android app. Go calls it from its own
// goroutines; implementations must be thread-safe and must not block for long.
type Platform interface {
	// Log receives one diagnostic line. It never contains keys or tokens.
	Log(line string)
	// StateChanged reports the connection state: connecting, pairing,
	// connected, retrying, rejected or stopped. detail is human-readable.
	StateChanged(state, detail string)
	// PairingSaved hands back the updated PC record to persist.
	PairingSaved(record string)
	// Apps returns the launchable apps as a JSON array of
	// {"pkg","cmp","name","userId"} objects.
	Apps() string
	// Status returns the phone status as JSON (see phoneStatus).
	Status() string
	// AudioUnavailable returns "" if phone audio can be streamed now, or the
	// reason it cannot.
	AudioUnavailable() string
	// OpenDisplay creates a virtual display of width x height and an H.264
	// encoder for it, then launches pkg/cmp on it (desktop when pkg is empty).
	// Answer with DisplayReady, giving the size actually used (an encoder may
	// support only a smaller one), or DisplayFailed.
	OpenDisplay(id int64, width, height, dpi int32, pkg, cmp string, userID int32)
	// ResizeDisplay resizes the display and its encoder. Answer with
	// DisplayResized or DisplayResizeFailed.
	ResizeDisplay(id int64, width, height, dpi int32)
	// CloseDisplay releases the display. No answer is expected.
	CloseDisplay(id int64)
	// RequestKeyFrame asks the encoder for an IDR frame.
	RequestKeyFrame(id int64)
	// Input injects one input event (JSON, see inputEvent) into the display.
	Input(id int64, event string)
	// StartAudio starts Opus capture; answer with AudioPacket calls or
	// AudioFailed. StopAudio stops it.
	StartAudio()
	StopAudio()
}

// Connection states reported through Platform.StateChanged.
const (
	StateConnecting = "connecting"
	StatePairing    = "pairing"
	StateConnected  = "connected"
	StateRetrying   = "retrying"
	StateRejected   = "rejected"
	StateStopped    = "stopped"
)

// errRejected means the PC refused this phone's credentials; retrying cannot help.
var errRejected = errors.New("rejected by the PC")

// lastID numbers stream sessions for the whole process, so an id is never
// reused even across reconnects and new Session objects.
var lastID atomic.Int64

func nextID() int64 { return lastID.Add(1) }

// Session keeps one phone connected to one PC, reconnecting as needed.
type Session struct {
	p        Platform
	deviceID string
	name     string

	mu      sync.Mutex
	record  pcRecord
	started bool
	stop    chan struct{}
	done    chan struct{}
	current *conn
}

// NewSession creates a session for this phone. deviceID is the phone's stable
// identity (see NewDeviceID); name is shown on the PC.
func NewSession(p Platform, deviceID, name string) (*Session, error) {
	if p == nil {
		return nil, errors.New("platform is required")
	}
	raw, err := base64.StdEncoding.DecodeString(deviceID)
	if err != nil || len(raw) != 16 {
		return nil, errors.New("device id must be base64 of 16 bytes")
	}
	if name == "" {
		name = "Android phone"
	}
	return &Session{p: p, deviceID: deviceID, name: name}, nil
}

// Start connects to the PC described by record (from ParseInvite or a previous
// PairingSaved) and keeps reconnecting until Stop.
func (s *Session) Start(record string) error {
	var r pcRecord
	if err := json.Unmarshal([]byte(record), &r); err != nil {
		return fmt.Errorf("invalid PC record: %w", err)
	}
	if r.Key == "" {
		key, err := randomBase64(32)
		if err != nil {
			return err
		}
		r.Key = key
	}
	if err := r.validate(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.started {
		return errors.New("session already started")
	}
	s.started, s.record = true, r
	s.stop, s.done = make(chan struct{}), make(chan struct{})
	go s.run()
	return nil
}

// Stop disconnects and releases every display. It waits for the connection to
// finish closing.
func (s *Session) Stop() {
	s.mu.Lock()
	if !s.started {
		s.mu.Unlock()
		return
	}
	select {
	case <-s.stop:
	default:
		close(s.stop)
	}
	c, done := s.current, s.done
	s.mu.Unlock()
	if c != nil {
		c.shutdown()
	}
	<-done
}

func (s *Session) logf(format string, args ...any) { s.p.Log(fmt.Sprintf(format, args...)) }

func (s *Session) stopped() bool {
	select {
	case <-s.stop:
		return true
	default:
		return false
	}
}

func (s *Session) run() {
	defer close(s.done)
	defer s.p.StateChanged(StateStopped, "")
	backoff := 2 * time.Second
	for !s.stopped() {
		s.mu.Lock()
		r := s.record
		s.mu.Unlock()
		if r.Paired {
			s.p.StateChanged(StateConnecting, r.Name)
		} else {
			s.p.StateChanged(StatePairing, r.Name)
		}
		began := time.Now()
		err := s.connectOnce(r)
		if s.stopped() {
			return
		}
		if errors.Is(err, errRejected) {
			detail := "The PC refused the pairing code. Show a fresh pairing QR code on the PC and scan it again."
			if r.Paired {
				detail = "The PC no longer trusts this phone. Remove the phone on the PC if it is still listed, then scan a fresh pairing QR code."
			}
			s.logf("[session] %v", err)
			s.p.StateChanged(StateRejected, detail)
			return
		}
		if time.Since(began) > time.Minute {
			backoff = 2 * time.Second
		}
		s.logf("[session] disconnected: %v; retrying in %s", err, backoff)
		s.p.StateChanged(StateRetrying, err.Error())
		select {
		case <-s.stop:
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

// dial tries every known address of the PC with the pinned certificate.
func (s *Session) dial(r pcRecord) (*websocket.Conn, error) {
	pin, err := base64.StdEncoding.DecodeString(r.FP)
	if err != nil || len(pin) != sha256.Size {
		return nil, errors.New("invalid certificate fingerprint")
	}
	dialer := websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
		NetDialContext:   (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			// The PC uses a self-signed certificate; it is authenticated by the
			// SHA-256 pin from its pairing QR code instead of a CA chain.
			InsecureSkipVerify: true,
			VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
				if len(raw) == 0 {
					return errors.New("the PC sent no certificate")
				}
				sum := sha256.Sum256(raw[0])
				if subtle.ConstantTimeCompare(sum[:], pin) != 1 {
					return errors.New("the PC's certificate does not match its pairing code")
				}
				return nil
			},
		},
	}
	var errs []error
	for _, host := range r.Hosts {
		if s.stopped() {
			return nil, errors.New("stopped")
		}
		url := "wss://" + net.JoinHostPort(host, strconv.Itoa(r.Port)) + "/readyfor/"
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		ws, _, err := dialer.DialContext(ctx, url, nil)
		cancel()
		if err == nil {
			s.logf("[session] connected to %s", net.JoinHostPort(host, strconv.Itoa(r.Port)))
			return ws, nil
		}
		errs = append(errs, fmt.Errorf("%s: %w", host, err))
	}
	return nil, errors.Join(errs...)
}

func (s *Session) connectOnce(r pcRecord) error {
	ws, err := s.dial(r)
	if err != nil {
		return err
	}
	c := newConn(s, ws)
	s.mu.Lock()
	if s.stopped() {
		s.mu.Unlock()
		_ = ws.Close()
		return errors.New("stopped")
	}
	s.current = c
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		if s.current == c {
			s.current = nil
		}
		s.mu.Unlock()
	}()
	return c.serve(r)
}

// withConn runs f on the current connection and reports whether there was one.
func (s *Session) withConn(f func(*conn)) bool {
	s.mu.Lock()
	c := s.current
	s.mu.Unlock()
	if c != nil {
		f(c)
	}
	return c != nil
}

// savePairing records that the PC accepted this phone.
func (s *Session) savePairing(name string) {
	s.mu.Lock()
	s.record.Paired = true
	s.record.Token = ""
	if name != "" {
		s.record.Name = name
	}
	r := s.record
	s.mu.Unlock()
	b, err := json.Marshal(r)
	if err != nil {
		s.logf("[session] saving pairing: %v", err)
		return
	}
	s.p.PairingSaved(string(b))
}

// ---- calls from the Android app ----

// DisplayReady reports that the virtual display for id exists.
func (s *Session) DisplayReady(id int64, displayID, width, height int32) {
	if !s.withConn(func(c *conn) { c.displayReady(id, int(displayID), int(width), int(height)) }) {
		// The connection ended while the display was being created.
		s.p.CloseDisplay(id)
	}
}

// DisplayFailed reports that the display for id could not be created or that
// the app could not be launched on it.
func (s *Session) DisplayFailed(id int64, code int32, message string) {
	s.withConn(func(c *conn) { c.displayEnded(id, int(code), message) })
}

// DisplayClosed reports that the display for id ended on the phone.
func (s *Session) DisplayClosed(id int64, code int32, message string) {
	s.withConn(func(c *conn) { c.displayEnded(id, int(code), message) })
}

// DisplayResized reports the new raster after ResizeDisplay.
func (s *Session) DisplayResized(id int64, width, height int32) {
	s.withConn(func(c *conn) { c.displayResized(id, int(width), int(height)) })
}

// DisplayResizeFailed reports that ResizeDisplay did not change the display.
func (s *Session) DisplayResizeFailed(id int64, code int32) {
	s.withConn(func(c *conn) { c.displayResizeFailed(id, int(code)) })
}

// VideoFrame delivers one encoded H.264 access unit in Annex B format. Key
// frames must carry SPS and PPS. ptsUs is the encoder presentation time.
func (s *Session) VideoFrame(id int64, data []byte, ptsUs int64) {
	s.withConn(func(c *conn) { c.videoFrame(id, data, ptsUs) })
}

// AudioPacket delivers one raw Opus packet (48 kHz).
func (s *Session) AudioPacket(data []byte) {
	s.withConn(func(c *conn) { c.audioPacket(data) })
}

// AudioFailed reports that audio capture stopped or could not start.
func (s *Session) AudioFailed(message string) {
	s.withConn(func(c *conn) { c.audioFailed(message) })
}

// AppsChanged re-sends the app list.
func (s *Session) AppsChanged() {
	s.withConn(func(c *conn) { c.sendAppList() })
}

// StatusChanged re-sends the phone status.
func (s *Session) StatusChanged() {
	s.withConn(func(c *conn) { c.sendStatus() })
}

// ---- package-level helpers for the app ----

// ParseInvite validates the text of a pairing QR code and returns a PC record
// to pass to Session.Start.
func ParseInvite(text string) (string, error) {
	r, err := parseInvite(text)
	if err != nil {
		return "", err
	}
	b, err := json.Marshal(r)
	return string(b), err
}

// NewDeviceID returns a fresh random phone identity.
func NewDeviceID() (string, error) { return randomBase64(16) }

// RecordInfo returns {"pcDeviceId","pcName","paired"} of a PC record for display.
func RecordInfo(record string) (string, error) {
	var r pcRecord
	if err := json.Unmarshal([]byte(record), &r); err != nil {
		return "", err
	}
	b, err := json.Marshal(map[string]any{"pcDeviceId": r.DeviceID, "pcName": r.Name, "paired": r.Paired})
	return string(b), err
}

// MergeRecord returns invite (a new record from ParseInvite) carrying over the
// key of saved, a record for the same PC. rfproto refuses a changed key for a
// phone it already knows, so a re-scan must reuse the saved key.
func MergeRecord(invite, saved string) (string, error) {
	var in, old pcRecord
	if err := json.Unmarshal([]byte(invite), &in); err != nil {
		return "", err
	}
	if saved != "" {
		if err := json.Unmarshal([]byte(saved), &old); err != nil {
			return "", err
		}
		if old.DeviceID == in.DeviceID && validKey(old.Key) {
			in.Key = old.Key
		}
	}
	b, err := json.Marshal(in)
	return string(b), err
}

// SetAndroidVersion tells the network layer which Android SDK level it runs
// on. Android 11 (SDK 30) and later forbid the netlink request Go's standard
// interface listing uses, which WebRTC needs for its ICE candidates; anet
// switches to a permitted request when told so. Call it before Start.
func SetAndroidVersion(sdk int32) {
	if sdk >= 30 {
		anet.SetAndroidVersion(11)
	} else if sdk > 0 {
		anet.SetAndroidVersion(10)
	}
}
