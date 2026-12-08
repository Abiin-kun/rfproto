package rfphone

// End-to-end test against a real rfproto binary. It runs only when
// RFPROTO_BIN names one (built with SDL3) and ffmpeg with libx264 and libopus
// is installed:
//
//	RFPROTO_BIN=/path/to/rfproto go test -run TestRfprotoEndToEnd -v
//
// rfproto runs headless with SDL's dummy drivers. The fake phone platform
// streams real H.264 and Opus that rfproto must decode.

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// lockedBuffer collects rfproto's log.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// accessUnits splits an Annex B stream written with x264's aud=1 at each
// access unit delimiter.
func accessUnits(t *testing.T, data []byte) [][]byte {
	t.Helper()
	marker := []byte{0, 0, 0, 1, 9}
	var units [][]byte
	for len(data) > 0 {
		next := bytes.Index(data[len(marker):], marker)
		if next < 0 {
			units = append(units, data)
			break
		}
		units = append(units, data[:next+len(marker)])
		data = data[next+len(marker):]
	}
	if len(units) < 10 {
		t.Fatalf("only %d access units", len(units))
	}
	return units
}

// oggOpusPackets extracts the audio packets of an Ogg Opus file.
func oggOpusPackets(t *testing.T, data []byte) [][]byte {
	t.Helper()
	var packets [][]byte
	var current []byte
	for len(data) >= 27 {
		if string(data[:4]) != "OggS" {
			t.Fatal("bad Ogg page")
		}
		segments := int(data[26])
		table := data[27 : 27+segments]
		body := data[27+segments:]
		for _, lace := range table {
			current = append(current, body[:lace]...)
			body = body[lace:]
			if lace < 255 {
				packets = append(packets, current)
				current = nil
			}
		}
		size := 27 + segments
		for _, lace := range table {
			size += int(lace)
		}
		data = data[size:]
	}
	if len(packets) < 10 || !bytes.HasPrefix(packets[0], []byte("OpusHead")) {
		t.Fatal("not an Ogg Opus file")
	}
	return packets[2:] // skip OpusHead and OpusTags
}

func ffmpeg(t *testing.T, args ...string) []byte {
	t.Helper()
	out := filepath.Join(t.TempDir(), "out")
	cmd := exec.Command("ffmpeg", append(append([]string{"-hide_banner", "-loglevel", "error"}, args...), out)...)
	if msg, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v\n%s", err, msg)
	}
	b, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func h264(t *testing.T, w, h int) [][]byte {
	return accessUnits(t, ffmpeg(t, "-f", "lavfi", "-i", fmt.Sprintf("testsrc2=size=%dx%d:rate=30", w, h), "-t", "3",
		"-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "30", "-bf", "0",
		"-x264-params", "repeat-headers=1:aud=1", "-f", "h264"))
}

// mediaPlatform behaves like the Android app: a display becomes ready, then
// its encoder produces frames until it is closed.
type mediaPlatform struct {
	*fakePlatform
	s                   *Session
	landscape, portrait [][]byte
	opus                [][]byte

	mu       sync.Mutex
	displays map[int64]*mediaDisplay
	audio    chan struct{}
}

type mediaDisplay struct {
	stop     chan struct{}
	portrait atomic.Bool
}

func (m *mediaPlatform) OpenDisplay(id int64, w, h, dpi int32, pkg, cmp string, user int32) {
	m.fakePlatform.OpenDisplay(id, w, h, dpi, pkg, cmp, user)
	d := &mediaDisplay{stop: make(chan struct{})}
	d.portrait.Store(h > w)
	m.mu.Lock()
	m.displays[id] = d
	m.mu.Unlock()
	go func() {
		m.s.DisplayReady(id, int32(100+id), w, h)
		ticker := time.NewTicker(time.Second / 30)
		defer ticker.Stop()
		var pts int64
		for i := 0; ; i++ {
			select {
			case <-d.stop:
				return
			case <-ticker.C:
			}
			units := m.landscape
			if d.portrait.Load() {
				units = m.portrait
			}
			m.s.VideoFrame(id, units[i%len(units)], pts)
			pts += 33333
		}
	}()
}

func (m *mediaPlatform) ResizeDisplay(id int64, w, h, dpi int32) {
	m.fakePlatform.ResizeDisplay(id, w, h, dpi)
	m.mu.Lock()
	d := m.displays[id]
	m.mu.Unlock()
	if d == nil {
		go m.s.DisplayResizeFailed(id, codeGeneric)
		return
	}
	d.portrait.Store(h > w)
	go m.s.DisplayResized(id, w, h)
}

func (m *mediaPlatform) CloseDisplay(id int64) {
	m.fakePlatform.CloseDisplay(id)
	m.mu.Lock()
	d := m.displays[id]
	delete(m.displays, id)
	m.mu.Unlock()
	if d != nil {
		close(d.stop)
	}
}

func (m *mediaPlatform) StartAudio() {
	m.fakePlatform.StartAudio()
	stop := make(chan struct{})
	m.mu.Lock()
	m.audio = stop
	m.mu.Unlock()
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			case <-ticker.C:
				m.s.AudioPacket(m.opus[i%len(m.opus)])
			}
		}
	}()
}

func (m *mediaPlatform) StopAudio() {
	m.fakePlatform.StopAudio()
	m.mu.Lock()
	if m.audio != nil {
		close(m.audio)
		m.audio = nil
	}
	m.mu.Unlock()
}

// ---- rfproto control API ----

type ctlState struct {
	Connected bool `json:"connected"`
	Apps      []struct {
		ID, Name, Package string
	} `json:"apps"`
	AppLimit int `json:"appLimit"`
	Sessions []struct {
		ID          string `json:"id"`
		Mode        string `json:"mode"`
		State       string `json:"state"`
		Width       int    `json:"width"`
		Height      int    `json:"height"`
		DisplayID   int    `json:"displayId"`
		Touch       bool   `json:"touch"`
		Error       string `json:"error"`
		Orientation string `json:"orientation"`
	} `json:"sessions"`
	Audio struct {
		State, Error string
	} `json:"audio"`
}

type ctlClient struct {
	t    *testing.T
	base string
	log  *lockedBuffer
}

func (c *ctlClient) state() ctlState {
	c.t.Helper()
	resp, err := http.Get(c.base + "/state")
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	var s ctlState
	if err := json.NewDecoder(resp.Body).Decode(&s); err != nil {
		c.t.Fatal(err)
	}
	return s
}

func (c *ctlClient) post(path string, body any) map[string]string {
	c.t.Helper()
	b, _ := json.Marshal(body)
	resp, err := http.Post(c.base+path, "application/json", bytes.NewReader(b))
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		c.t.Fatalf("POST %s: %d %s", path, resp.StatusCode, raw)
	}
	var out map[string]string
	_ = json.Unmarshal(raw, &out)
	return out
}

func (c *ctlClient) until(what string, ok func(ctlState) bool) ctlState {
	c.t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		s := c.state()
		if ok(s) {
			return s
		}
		if time.Now().After(deadline) {
			c.t.Fatalf("timed out waiting for %s; state %+v\nrfproto log:\n%s", what, s, c.log.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// logLines waits until rfproto has logged at least n lines containing all
// the substrings.
func (c *ctlClient) logLines(what string, n int, substrings ...string) {
	c.t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		count := 0
		for _, line := range strings.Split(c.log.String(), "\n") {
			all := true
			for _, s := range substrings {
				all = all && strings.Contains(line, s)
			}
			if all {
				count++
			}
		}
		if count >= n {
			return
		}
		if time.Now().After(deadline) {
			c.t.Fatalf("rfproto logged %s %d times, want %d\n%s", what, count, n, c.log.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestRfprotoEndToEnd(t *testing.T) {
	bin := os.Getenv("RFPROTO_BIN")
	if bin == "" {
		t.Skip("set RFPROTO_BIN to an rfproto binary to run the end-to-end test")
	}
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg is required")
	}
	media := &mediaPlatform{fakePlatform: newFakePlatform(), displays: map[int64]*mediaDisplay{},
		landscape: h264(t, 1280, 720), portrait: h264(t, 720, 1280),
		opus: oggOpusPackets(t, ffmpeg(t, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-ac", "2", "-t", "2",
			"-c:a", "libopus", "-b:a", "64k", "-frame_duration", "20", "-f", "ogg"))}

	dir := filepath.Join(t.TempDir(), "state")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	port, ctlPort := freePort(t), freePort(t)
	const pcID, token = "RTJFUENJREVOVElUWTAxMg==", "e2e-invite-token"
	cmd := exec.Command(bin, "serve", "-dir", dir, "-port", fmt.Sprint(port), "-ip", "127.0.0.1", "-token", token,
		"-id", pcID, "-name", "E2EPC", "-noqr", "-ctl", fmt.Sprintf("127.0.0.1:%d", ctlPort))
	cmd.Env = append(os.Environ(), "SDL_VIDEODRIVER=dummy", "SDL_AUDIODRIVER=dummy")
	log := &lockedBuffer{}
	cmd.Stdout, cmd.Stderr = log, log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Signal(os.Interrupt)
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
		if t.Failed() || os.Getenv("RFPROTO_LOG") != "" {
			t.Logf("rfproto log:\n%s", log.String())
		}
	})
	ctl := &ctlClient{t: t, base: fmt.Sprintf("http://127.0.0.1:%d", ctlPort), log: log}
	ctl.logLines("its TLS listener", 1, "listening TLS")

	certPEM, err := os.ReadFile(filepath.Join(dir, "cert.pem"))
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(certPEM)
	sum := sha256.Sum256(block.Bytes)
	invite := testInvite(t, pcID, "E2EPC", base64.StdEncoding.EncodeToString(sum[:]), token, []string{"127.0.0.1"}, "E2EPC", port)
	record, err := ParseInvite(invite)
	if err != nil {
		t.Fatal(err)
	}

	phoneID, _ := NewDeviceID()
	s, err := NewSession(media, phoneID, "E2E phone")
	if err != nil {
		t.Fatal(err)
	}
	media.s = s
	if err := s.Start(record); err != nil {
		t.Fatal(err)
	}
	media.wait(t, "saved")
	media.wait(t, "state connected E2EPC")
	st := ctl.until("the app catalog", func(s ctlState) bool { return s.Connected && len(s.Apps) == 1 && s.AppLimit == maxStreams })
	if st.Apps[0].Name != "Notes" || st.Apps[0].Package != "com.example.notes" {
		t.Fatalf("catalog %+v", st.Apps)
	}

	// Mobile desktop: service 1, then the service-15 launch, WebRTC, display.
	desktop := ctl.post("/launch", map[string]any{"op": "launch", "mode": "desktop", "width": 1280, "height": 720})["sessionId"]
	desktopStream := openedID(t, media.wait(t, "open "))
	st = ctl.until("the desktop stream", func(s ctlState) bool {
		return len(s.Sessions) == 1 && s.Sessions[0].State == "connected"
	})
	if d := st.Sessions[0]; d.ID != desktop || d.Mode != "desktop" || d.Width != 1280 || d.Height != 720 || d.DisplayID < 100 || !d.Touch {
		t.Fatalf("desktop session %+v", d)
	}
	ctl.logLines("decoded desktop video", 1, "native video", "decoded video/H264 1280x720")
	// rfproto requests phone audio once a display is connected.
	ctl.until("phone audio", func(s ctlState) bool { return s.Audio.State == "connected" })
	ctl.logLines("decoded phone audio", 1, "native audio", "decoded audio/opus")

	// Orientation goes through service-15 cmd 17 and the resize notice.
	ctl.post("/orientation", map[string]any{"sessionId": desktop, "orientation": "portrait"})
	st = ctl.until("portrait", func(s ctlState) bool {
		return len(s.Sessions) == 1 && s.Sessions[0].Orientation == "portrait"
	})
	if d := st.Sessions[0]; d.Width != 720 || d.Height != 1280 || d.State != "connected" {
		t.Fatalf("after orientation %+v", d)
	}
	time.Sleep(2 * time.Second) // portrait frames are now flowing
	if d := ctl.state().Sessions; len(d) != 1 || d[0].State != "connected" {
		t.Fatalf("desktop after portrait frames: %+v", d)
	}

	// An app from the catalog.
	app := ctl.post("/launch", map[string]any{"op": "launch", "mode": "app", "appId": st.Apps[0].ID, "width": 1920, "height": 1080})["sessionId"]
	st = ctl.until("the app stream", func(s ctlState) bool {
		for _, x := range s.Sessions {
			if x.ID == app && x.State == "connected" && x.Width == 1920 && x.Height == 1080 {
				return true
			}
		}
		return false
	})
	// The fake encoder always produces 1280x720 or 720x1280 pictures.
	ctl.logLines("decoded app video", 2, "native video", "decoded video/H264 1280x720")
	open := media.wait(t, "open ")
	if !strings.Contains(open, " 1920x1080 160 com.example.notes com.example.notes/.Main 0") {
		t.Fatalf("app open %q", open)
	}
	appStream := openedID(t, open)

	// The app closes on the phone: rfproto drops its window.
	s.DisplayClosed(appStream, 0, "")
	ctl.until("the app window to close", func(s ctlState) bool { return len(s.Sessions) == 1 && s.Sessions[0].ID == desktop })

	// The PC stops the desktop: the display is closed and audio stops.
	ctl.post("/stop", map[string]any{"sessionId": desktop})
	media.wait(t, fmt.Sprintf("close %d", desktopStream))
	media.wait(t, "stopaudio")
	ctl.until("no sessions", func(s ctlState) bool { return len(s.Sessions) == 0 })

	// Reconnect with the saved pairing key.
	s.Stop()
	media.wait(t, "state stopped")
	ctl.until("the phone to disconnect", func(s ctlState) bool { return !s.Connected })
	media.fakePlatform.mu.Lock()
	saved := media.fakePlatform.saved
	media.fakePlatform.mu.Unlock()
	s2, _ := NewSession(media, phoneID, "E2E phone")
	media.s = s2
	if err := s2.Start(saved); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s2.Stop)
	media.wait(t, "state connected E2EPC")
	ctl.until("reconnected catalog", func(s ctlState) bool { return s.Connected && len(s.Apps) == 1 })
	if strings.Contains(log.String(), "rejected") {
		t.Fatalf("rfproto rejected something:\n%s", log.String())
	}
}
