package rfphone

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
)

// invitePrefix is the literal that rfproto (and the vendor PC software) puts in
// front of the JSON in its pairing QR code.
const invitePrefix = "motorolardpconnection"

// pcRecord is everything the phone keeps about one PC. The Android app stores
// it as an opaque JSON string and hands it back to Session.Start.
type pcRecord struct {
	DeviceID string   `json:"pcDeviceId"`
	Name     string   `json:"pcName"`
	FP       string   `json:"fp"` // base64(sha256(certificate DER)), pinned
	Port     int      `json:"port"`
	Hosts    []string `json:"hosts"`
	Key      string   `json:"key,omitempty"`   // base64 of 32 random bytes, shared with the PC
	Token    string   `json:"token,omitempty"` // invitation token; only for the first pairing
	Paired   bool     `json:"paired"`
}

type inviteWsData struct {
	DeviceID   string                `json:"deviceId"`
	DeviceName string                `json:"deviceName"`
	Fp         string                `json:"fp"`
	Token      string                `json:"token"`
	Policies   []map[string][]string `json:"policies"`
	WsPort     int                   `json:"wsPort"`
}

type invitePayload struct {
	WsData inviteWsData `json:"wsData"`
	Ips    []string     `json:"ips"`
}

func parseInvite(text string) (pcRecord, error) {
	text = strings.TrimSpace(text)
	if !strings.HasPrefix(text, invitePrefix) {
		return pcRecord{}, errors.New("this is not an rfproto pairing code")
	}
	var inv invitePayload
	if err := json.Unmarshal([]byte(text[len(invitePrefix):]), &inv); err != nil {
		return pcRecord{}, fmt.Errorf("the pairing code is damaged: %w", err)
	}
	ws := inv.WsData
	if ws.DeviceID == "" {
		return pcRecord{}, errors.New("the pairing code has no PC identity")
	}
	if !validFingerprint(ws.Fp) {
		return pcRecord{}, errors.New("the pairing code has no valid certificate fingerprint")
	}
	if ws.Token == "" {
		return pcRecord{}, errors.New("the pairing code has no invitation token")
	}
	if ws.WsPort <= 0 || ws.WsPort > 65535 {
		return pcRecord{}, errors.New("the pairing code has no valid port")
	}
	var hosts []string
	seen := map[string]bool{}
	add := func(h string) {
		h = strings.TrimSpace(h)
		if ip := net.ParseIP(h); ip != nil && !seen[ip.String()] {
			seen[ip.String()] = true
			hosts = append(hosts, ip.String())
		}
	}
	// The policy lists name the addresses the PC itself chose for this
	// transport; the top-level list is every LAN address it has.
	for _, policy := range ws.Policies {
		for _, kind := range []string{"wifi", "usb"} {
			for _, h := range policy[kind] {
				add(h)
			}
		}
	}
	for _, h := range inv.Ips {
		add(h)
	}
	if len(hosts) == 0 {
		return pcRecord{}, errors.New("the pairing code has no IP address to connect to")
	}
	name := ws.DeviceName
	if name == "" {
		name = "PC"
	}
	return pcRecord{DeviceID: ws.DeviceID, Name: name, FP: ws.Fp, Port: ws.WsPort, Hosts: hosts, Token: ws.Token}, nil
}

func validFingerprint(fp string) bool {
	b, err := base64.StdEncoding.DecodeString(fp)
	return err == nil && len(b) == 32
}

// validKey mirrors rfproto's peers.go check: canonical base64 of 32 bytes.
func validKey(key string) bool {
	b, err := base64.StdEncoding.Strict().DecodeString(key)
	return err == nil && len(b) == 32 && base64.StdEncoding.EncodeToString(b) == key
}

func randomBase64(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(b), nil
}

func (r pcRecord) validate() error {
	if r.DeviceID == "" || !validFingerprint(r.FP) || r.Port <= 0 || r.Port > 65535 || len(r.Hosts) == 0 {
		return errors.New("the saved PC record is incomplete; pair again")
	}
	if r.Key != "" && !validKey(r.Key) {
		return errors.New("the saved pairing key is invalid; pair again")
	}
	if r.Paired && r.Key == "" {
		return errors.New("the saved pairing has no key; pair again")
	}
	if !r.Paired && r.Token == "" {
		return errors.New("this PC is not paired yet; scan its pairing code")
	}
	return nil
}
