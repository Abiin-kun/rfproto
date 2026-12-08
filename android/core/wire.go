package rfphone

import "encoding/json"

// Service ids, as used by rfproto (streaming.go, probe.go, appicons.go).
const (
	svcManager = 0
	svcDesktop = 1
	svcStream  = 15
	svcInput   = 16
	svcAppList = 17
	svcAudio   = 21
	svcStatus  = 25
)

// The phone tags its frames with senderId 1 (rfproto streaming.go: "The phone
// sends feature replies with senderId:1").
const phoneSenderID = 1

// outEnvelope is one frame from the phone to the PC.
type outEnvelope struct {
	DeviceID     string `json:"deviceId"`
	SrcServiceID int    `json:"srcServiceId"`
	ServiceID    int    `json:"serviceId"`
	MsgID        int64  `json:"msgId"`
	SenderID     int64  `json:"senderId"`
	Data         any    `json:"data"`
}

// inEnvelope is the routing part of one frame from the PC.
type inEnvelope struct {
	ServiceID *int            `json:"serviceId"`
	Data      json.RawMessage `json:"data"`
}

// command is the {ver, cmd, data} wrapper used by services 15 and 21 in both
// directions (rfproto streamCommandData).
type command struct {
	Ver  string          `json:"ver"`
	Cmd  *int            `json:"cmd"`
	Data json.RawMessage `json:"data"`
}

type outCommand struct {
	Ver  string `json:"ver"`
	Cmd  int    `json:"cmd"`
	Data any    `json:"data"`
}

// ---- manager (service 0) ----

type mgrDevice struct {
	DeviceID     string `json:"deviceId"`
	RealDeviceID string `json:"realDeviceId,omitempty"`
	DeviceName   string `json:"deviceName,omitempty"`
	Key          string `json:"key,omitempty"`
	IsPaired     bool   `json:"isPaired,omitempty"`
}

// mgrOut is the phone's hello (cmd 0) and pair-confirm (cmd 1). rfproto
// (peers.go authenticateHello / peerAuth.confirm) checks serviceId 0,
// srcServiceId 0, data.cmd, data.paired, data.token and data.device.
type mgrOut struct {
	Ver    int        `json:"ver"`
	Cmd    int        `json:"cmd"`
	Paired int        `json:"paired"`
	Token  string     `json:"token,omitempty"`
	Device *mgrDevice `json:"device,omitempty"`
}

// mgrIn is the PC's discovery reply (cmd 0) or pair-ack (cmd 1 = accepted,
// cmd 2 = rejected), rfproto reply.go.
type mgrIn struct {
	Cmd    *int `json:"cmd"`
	Paired int  `json:"paired"`
	Device *struct {
		DeviceID   string `json:"deviceId"`
		DeviceName string `json:"deviceName"`
	} `json:"device"`
}

// ---- streaming (services 1, 15, 21) ----

// launchRequest is the PC's service-15 cmd 1 (launch) and cmd 17 (resize)
// payload, rfproto streamLaunch/streamResize.
type launchRequest struct {
	Pkg                  string `json:"pkg"`
	Cmp                  string `json:"cmp"`
	UserID               int    `json:"userId"`
	ShortcutID           string `json:"shortcutId"`
	Width                int    `json:"width"`
	Height               int    `json:"height"`
	DisplayWidth         int    `json:"displayWidth"`
	DisplayHeight        int    `json:"displayHeight"`
	DisplayDensity       int    `json:"displayDensity"`
	SupportWebRTC        int    `json:"supportWebRTC"`
	SupportCustomDisplay bool   `json:"supportCustomDisplay"`
	DisplayID            *int   `json:"displayId"`
}

// sessionRef is the {sessionId, ...} payload of several PC commands.
type sessionRef struct {
	SessionID    int64  `json:"sessionId"`
	RequestID    int32  `json:"requestId"`
	Error        int    `json:"error"`
	IsWebRTC     int    `json:"isWebRTC"`
	WebRTCData   string `json:"webRTCData"`
	Protocol     int    `json:"protocol"`
	ProtocolData string `json:"protocolData"`
	Type         string `json:"type"`
	Data         string `json:"data"`
}

// phoneData is the payload of the phone's service-15/21 commands; field names
// and types follow rfproto streamPhoneData. Pointer fields are distinguished
// from zero by rfproto, so they are only sent when meaningful.
type phoneData struct {
	SessionID    int64  `json:"sessionId,omitempty"`
	RequestID    int32  `json:"requestId,omitempty"`
	Pkg          string `json:"pkg,omitempty"`
	Cmp          string `json:"cmp,omitempty"`
	UserID       int    `json:"userId"`
	ShortcutID   string `json:"shortcutId,omitempty"`
	Width        int    `json:"width,omitempty"`
	Height       int    `json:"height,omitempty"`
	DisplayID    *int   `json:"displayId,omitempty"`
	State        *int   `json:"state,omitempty"`
	Error        int    `json:"error"`
	Msg          string `json:"msg,omitempty"`
	SupportTouch *bool  `json:"supportTouch,omitempty"`
	IsWebRTC     int    `json:"isWebRTC,omitempty"`
	WebRTCData   string `json:"webRTCData,omitempty"`
	Protocol     int    `json:"protocol,omitempty"`
	ProtocolData string `json:"protocolData,omitempty"`
	Success      *bool  `json:"success,omitempty"`
	AppName      string `json:"appName,omitempty"`
}

// desktopRequest is the PC's service-1 payload (not wrapped in command).
type desktopRequest struct {
	Cmd        *int `json:"cmd"`
	Resolution *struct {
		Width  int `json:"width"`
		Height int `json:"height"`
	} `json:"resolution"`
}

// desktopEvent is the phone's service-1 payload (rfproto reads data.cmd,
// data.errorCode and data.msg).
type desktopEvent struct {
	Ver       string `json:"ver"`
	Cmd       int    `json:"cmd"`
	ErrorCode int    `json:"errorCode,omitempty"`
	Msg       string `json:"msg,omitempty"`
}

type rtcDescription struct {
	Type string `json:"type"`
	SDP  string `json:"sdp"`
}

// wireCandidate is the ICE candidate encoding inside data.data (rfproto
// streamWireCandidate).
type wireCandidate struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Label     uint16 `json:"label"`
	Candidate string `json:"candidate"`
}

// ---- input (service 16) ----

// inputMessage is rfproto streamInputMessage; note there is no ver wrapper.
type inputMessage struct {
	Cmd  *int `json:"cmd"`
	Data struct {
		DisplayID *int    `json:"displayId"`
		Key       int     `json:"key"`
		Down      bool    `json:"down"`
		MetaState int     `json:"metaState"`
		X         int     `json:"x"`
		Y         int     `json:"y"`
		Text      string  `json:"text"`
		Event     int     `json:"event"`
		PointerID int     `json:"pointerId"`
		Pressure  float64 `json:"pressure"`
	} `json:"data"`
}

// ---- app list (service 17) and status (service 25) ----

type appEntry struct {
	Pkg        string `json:"pkg"`
	Cmp        string `json:"cmp"`
	Name       string `json:"name"`
	UserID     int    `json:"userId"`
	ShortcutID string `json:"shortcutId,omitempty"`
}

func (a appEntry) key() string { return a.Pkg + "/" + a.Cmp + "/" + itoa(a.UserID) }

type appListReply struct {
	Ver      string     `json:"ver"`
	Cmd      int        `json:"cmd"`
	Apps     []appEntry `json:"apps"`
	AppLimit int        `json:"appLimit"`
}

// phoneStatus is the service-25 cmd-1 payload. rfproto's frontend observer
// decodes these keys with these exact JSON types (screen and usbReady are
// booleans); a type mismatch makes it drop the whole frame.
type phoneStatus struct {
	Cmd            int    `json:"cmd"`
	Ver            string `json:"ver"`
	Model          string `json:"model"`
	DeviceName     string `json:"deviceName"`
	Battery        int    `json:"battery"`
	IsCharging     bool   `json:"isCharging"`
	Wifi           bool   `json:"wifi"`
	WifiSignal     int    `json:"wifiSignal"`
	Data           bool   `json:"data"`
	DataSignal     int    `json:"dataSignal"`
	Bluetooth      bool   `json:"bluetooth"`
	Screen         bool   `json:"screen"`
	WallpaperState int    `json:"wallpaperState"`
	USBReady       bool   `json:"usbReady"`
}

func intp(v int) *int    { return &v }
func boolp(v bool) *bool { return &v }

func itoa(v int) string {
	b, _ := json.Marshal(v)
	return string(b)
}
