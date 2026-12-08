package rfphone

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

// The two structs below copy rfproto qr.go (inviteOuter, inviteWsData) so the
// test payload has exactly the shape the PC puts in its pairing QR code.
type testInviteOuter struct {
	Version string           `json:"version"`
	WsData  testInviteWsData `json:"wsData"`
	Ips     []string         `json:"ips,omitempty"`
}

type testInviteWsData struct {
	Ver        int                   `json:"ver"`
	Cmd        int                   `json:"cmd"`
	DeviceId   string                `json:"deviceId"`
	DeviceName string                `json:"deviceName"`
	Fp         string                `json:"fp"`
	Token      string                `json:"token"`
	Policies   []map[string][]string `json:"policies"`
	WsPort     int                   `json:"wsPort"`
	AppVer     string                `json:"appVer"`
	VerCode    int                   `json:"verCode"`
	Os         int                   `json:"os"`
	ScType     int                   `json:"scType"`
	Type       int                   `json:"type"`
	I3         int                   `json:"i3"`
	ServiceId  int                   `json:"serviceId"`
	ReqID      int                   `json:"reqId,omitempty"`
}

// testInvite builds a QR payload the way rfproto buildInvite does.
func testInvite(t *testing.T, deviceID, name, fp, token string, ips []string, wfd string, port int) string {
	t.Helper()
	var policies []map[string][]string
	if len(ips) > 0 {
		policies = append(policies, map[string][]string{"wifi": ips})
	}
	if wfd != "" {
		policies = append(policies, map[string][]string{"wfd": {wfd}})
	}
	b, err := json.Marshal(testInviteOuter{Version: "7.0.0", Ips: ips, WsData: testInviteWsData{
		Ver: 2, Cmd: 1, DeviceId: deviceID, DeviceName: name, Fp: fp, Token: token, Policies: policies,
		WsPort: port, AppVer: "09.0.3.013.000", VerCode: 903013000, Os: 6, ScType: 2, Type: 4, I3: 1, ServiceId: 19,
	}})
	if err != nil {
		t.Fatal(err)
	}
	return "motorolardpconnection" + string(b)
}

var testFP = base64.StdEncoding.EncodeToString(make([]byte, 32))

func TestParseInvite(t *testing.T) {
	text := testInvite(t, "pcid==", "Desk", testFP, "tok", []string{"192.168.1.5", "10.0.0.2"}, "Desk", 19527)
	r, err := parseInvite(text + "\n")
	if err != nil {
		t.Fatal(err)
	}
	if r.DeviceID != "pcid==" || r.Name != "Desk" || r.FP != testFP || r.Token != "tok" || r.Port != 19527 || r.Paired || r.Key != "" {
		t.Fatalf("unexpected record %+v", r)
	}
	if strings.Join(r.Hosts, ",") != "192.168.1.5,10.0.0.2" {
		t.Fatalf("hosts = %v", r.Hosts)
	}
}

func TestParseInviteUSBPolicyFirst(t *testing.T) {
	payload := `motorolardpconnection{"wsData":{"deviceId":"pc","fp":"` + testFP + `","token":"t","wsPort":1,` +
		`"policies":[{"usb":["192.168.42.1"]},{"wifi":["10.0.0.9","192.168.42.1"]}]},"ips":["10.0.0.9","fe80::1"]}`
	r, err := parseInvite(payload)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(r.Hosts, ",") != "192.168.42.1,10.0.0.9,fe80::1" || r.Name != "PC" {
		t.Fatalf("record %+v", r)
	}
}

func TestParseInviteRejects(t *testing.T) {
	good := func() testInviteWsData {
		return testInviteWsData{DeviceId: "pc", Fp: testFP, Token: "t", WsPort: 5,
			Policies: []map[string][]string{{"wifi": {"10.0.0.1"}}}}
	}
	cases := map[string]func(*testInviteWsData){
		"no id":       func(w *testInviteWsData) { w.DeviceId = "" },
		"short fp":    func(w *testInviteWsData) { w.Fp = base64.StdEncoding.EncodeToString(make([]byte, 20)) },
		"bad fp":      func(w *testInviteWsData) { w.Fp = "!!" },
		"no token":    func(w *testInviteWsData) { w.Token = "" },
		"port 0":      func(w *testInviteWsData) { w.WsPort = 0 },
		"port 70000":  func(w *testInviteWsData) { w.WsPort = 70000 },
		"no address":  func(w *testInviteWsData) { w.Policies = nil },
		"bad address": func(w *testInviteWsData) { w.Policies = []map[string][]string{{"wifi": {"host.example"}}} },
	}
	for name, mutate := range cases {
		w := good()
		mutate(&w)
		b, _ := json.Marshal(testInviteOuter{WsData: w})
		if _, err := parseInvite("motorolardpconnection" + string(b)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for _, text := range []string{"", "hello", "motorolardpconnection{", "motorolardpconnection[]"} {
		if _, err := parseInvite(text); err == nil {
			t.Errorf("%q accepted", text)
		}
	}
	w := good()
	b, _ := json.Marshal(testInviteOuter{WsData: w})
	if _, err := parseInvite("motorolardpconnection" + string(b)); err != nil {
		t.Fatalf("baseline rejected: %v", err)
	}
}

func TestValidKeyMatchesRfproto(t *testing.T) {
	key, err := randomBase64(32)
	if err != nil || !validKey(key) {
		t.Fatalf("fresh key %q invalid: %v", key, err)
	}
	for _, bad := range []string{"", key[:len(key)-1], base64.RawStdEncoding.EncodeToString(make([]byte, 32)),
		base64.StdEncoding.EncodeToString(make([]byte, 31)), base64.URLEncoding.EncodeToString([]byte(strings.Repeat("\xff", 32)))} {
		if validKey(bad) {
			t.Errorf("%q accepted", bad)
		}
	}
	// Non-canonical padding bits decode leniently but are not canonical.
	canon := base64.StdEncoding.EncodeToString(make([]byte, 32)) // ends in "A="
	if !validKey(canon) || validKey(canon[:len(canon)-2]+"B=") {
		t.Error("canonical check wrong")
	}
}

func TestRecordValidate(t *testing.T) {
	key, _ := randomBase64(32)
	base := pcRecord{DeviceID: "pc", FP: testFP, Port: 1, Hosts: []string{"10.0.0.1"}}
	unpaired := base
	unpaired.Token = "t"
	if err := unpaired.validate(); err != nil {
		t.Fatal(err)
	}
	paired := base
	paired.Paired, paired.Key = true, key
	if err := paired.validate(); err != nil {
		t.Fatal(err)
	}
	for name, r := range map[string]pcRecord{
		"no token":      base,
		"paired no key": func() pcRecord { r := base; r.Paired = true; return r }(),
		"bad key":       func() pcRecord { r := paired; r.Key = "abc"; return r }(),
		"no hosts":      func() pcRecord { r := paired; r.Hosts = nil; return r }(),
	} {
		if r.validate() == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestMergeRecordKeepsKey(t *testing.T) {
	invite, err := ParseInvite(testInvite(t, "pc", "Desk", testFP, "tok", []string{"10.0.0.1"}, "", 9))
	if err != nil {
		t.Fatal(err)
	}
	key, _ := randomBase64(32)
	saved, _ := json.Marshal(pcRecord{DeviceID: "pc", FP: testFP, Port: 9, Hosts: []string{"10.0.0.1"}, Key: key, Paired: true})
	merged, err := MergeRecord(invite, string(saved))
	if err != nil {
		t.Fatal(err)
	}
	var r pcRecord
	_ = json.Unmarshal([]byte(merged), &r)
	if r.Key != key || r.Token != "tok" || r.Paired {
		t.Fatalf("merged %+v", r)
	}
	other, _ := json.Marshal(pcRecord{DeviceID: "other", Key: key})
	merged, _ = MergeRecord(invite, string(other))
	r = pcRecord{}
	_ = json.Unmarshal([]byte(merged), &r)
	if r.Key != "" {
		t.Fatal("key of another PC was reused")
	}
	info, err := RecordInfo(merged)
	if err != nil || info != `{"paired":false,"pcDeviceId":"pc","pcName":"Desk"}` {
		t.Fatalf("info %s %v", info, err)
	}
}

func TestOpusDuration(t *testing.T) {
	cases := []struct {
		packet []byte
		ms     float64
	}{
		{[]byte{0 << 3}, 10},           // SILK NB 10 ms, one frame
		{[]byte{3 << 3}, 60},           // SILK NB 60 ms
		{[]byte{(13 << 3) | 1}, 40},    // Hybrid FB 20 ms, two frames
		{[]byte{(31 << 3) | 0}, 20},    // CELT FB 20 ms (the usual encoder output)
		{[]byte{(28 << 3) | 0}, 2.5},   // CELT FB 2.5 ms
		{[]byte{(31 << 3) | 3, 3}, 60}, // code 3, three 20 ms frames
		{[]byte{(31 << 3) | 3, 0x80 | 6}, 120},
		{[]byte{(31 << 3) | 3, 7}, 0}, // 140 ms is invalid
		{[]byte{(31 << 3) | 3}, 0},    // truncated
		{nil, 0},
	}
	for _, c := range cases {
		got := opusDuration(c.packet)
		if got.Seconds()*1000 != c.ms {
			t.Errorf("%x: %v, want %vms", c.packet, got, c.ms)
		}
	}
}

func TestNewSessionValidation(t *testing.T) {
	if _, err := NewSession(nil, "", ""); err == nil {
		t.Fatal("nil platform accepted")
	}
	p := newFakePlatform()
	if _, err := NewSession(p, "short", ""); err == nil {
		t.Fatal("short id accepted")
	}
	id, _ := NewDeviceID()
	s, err := NewSession(p, id, "")
	if err != nil || s.name != "Android phone" {
		t.Fatalf("%v %v", s, err)
	}
	if err := s.Start(`{"pcDeviceId":"pc"}`); err == nil {
		t.Fatal("incomplete record accepted")
	}
}
