package hik

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/pion/rtp"
)

const testSerial = "TEST00001"

// service stands in for Hik-Connect: the account API, a P2P server that reaches
// no device, and the relay.
type service struct {
	t   *testing.T
	api *httptest.Server
	p2p *net.UDPConn
	tcp net.Listener

	mu        sync.Mutex
	hosts     []string // where a sign-in was asked for
	signIns   int
	code      int    // answer to a sign-in
	area      string // server named in the answer
	expired   bool   // the first session is no longer accepted
	encrypted int
	setups    int      // P2P requests
	requests  []string // stream addresses the relay was asked for
	moves     int      // times the relay sends on to another server
	result    byte     // refusal of the relay
	stream    func(net.Conn)
}

func newService(t *testing.T) (*service, *Account) {
	s := &service{t: t, code: 200, area: "apiirus.hik-connectru.com"}
	s.api = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.api.Close)
	var err error
	if s.p2p, err = net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.p2p.Close() })
	go s.refuse()
	if s.tcp, err = net.Listen("tcp4", "127.0.0.1:0"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.tcp.Close() })
	go s.relay()

	old := dialRelay
	dialRelay = func(ctx context.Context, address string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp4", address)
	}
	t.Cleanup(func() { dialRelay = old })

	a := NewAccount("apiirus.hik-connectru.com", "viewer@example.com", "secret")
	target, _ := url.Parse(s.api.URL)
	a.http.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Scheme != "https" {
			t.Errorf("credentials without TLS to %s", r.URL.Host)
		}
		r.Header.Set("X-Host", r.URL.Host)
		r.URL.Scheme, r.URL.Host = "http", target.Host
		return http.DefaultTransport.RoundTrip(r)
	})
	return s, a
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func (s *service) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = r.ParseForm()
	type m = map[string]any
	ok := m{"code": 200}
	say := func(v m) { _ = json.NewEncoder(w).Encode(v) }
	if r.URL.Path == "/v3/users/login/v2" {
		s.hosts = append(s.hosts, r.Header.Get("X-Host"))
		s.signIns++
		if r.Form.Get("password") != "5ebe2294ecd0e0f08eab7690d2a6ee69" {
			s.t.Error("the password is not sent as its MD5")
		}
		code := s.code
		if code == otherRegion && len(s.hosts) > 1 {
			code = 200
		}
		claims := base64.RawURLEncoding.EncodeToString([]byte(`{"aud":"user1"}`))
		say(m{"meta": m{"code": code}, "loginSession": m{"sessionId": fmt.Sprintf("h.%s.%d", claims, s.signIns)}, "loginArea": m{"apiDomain": s.area}})
		return
	}
	if s.expired && strings.HasSuffix(r.Header.Get("sessionId"), ".1") {
		say(m{"meta": m{"code": 401}})
		return
	}
	port := func(a net.Addr) int { _, p, _ := net.SplitHostPort(a.String()); n := 0; fmt.Sscan(p, &n); return n }
	switch r.URL.Path {
	case "/v3/userdevices/v1/resources/pagelist":
		if r.Form.Get("offset") == "0" { // the device is on the second page
			others := make([]m, pageSize)
			for i := range others {
				others[i] = m{"deviceSerial": fmt.Sprintf("OTHER%d", i), "status": 0}
			}
			say(m{"meta": ok, "deviceInfos": others})
			return
		}
		say(m{
			"meta": ok, "deviceInfos": []m{{"deviceSerial": testSerial, "name": "Recorder", "deviceType": "DVR", "status": 1}},
			"P2P":        m{testSerial: []m{{"ip": "127.0.0.1", "port": port(s.p2p.LocalAddr())}}},
			"KMS":        m{testSerial: m{"secretKey": strings.Repeat("k", 64), "version": "101"}},
			"CONNECTION": m{testSerial: m{"wanIp": "192.0.2.1", "netStreamPort": 9020}},
			"STATUS":     m{testSerial: m{"isEncrypt": s.encrypted}},
			"resourceInfos": []m{
				{"resourceId": "r1", "deviceSerial": testSerial, "localIndex": "1", "streamBizUrl": "?biz=4"},
				{"resourceId": "r2", "deviceSerial": testSerial, "localIndex": 2, "streamBizUrl": "biz=4"},
			},
			"VTM": m{"r1": m{"externalIp": "127.0.0.1", "port": port(s.tcp.Addr())}, "r2": m{"domain": "127.0.0.1", "port": port(s.tcp.Addr())}},
		})
	case "/v3/userdevices/v1/cameras/info":
		if r.Form.Get("deviceSerial") != testSerial {
			say(m{"meta": m{"code": 2000}})
			return
		}
		say(m{"meta": ok, "cameraInfos": []m{
			{"cameraName": "Gate", "channelNo": 1, "videoQualityInfos": []m{{"streamType": 2}, {"streamType": 1}, {"streamType": 1}}},
			{"channelNo": 2},
		}})
	case "/api/p2p/configurations":
		say(m{"resultCode": "0", "secret": m{"version": 1, "saltIndex": 3, "data": "[" + strings.TrimSuffix(strings.Repeat("-7,", 32), ",") + "]"}})
	case "/api/user/token/get":
		if r.Form.Get("sessionId") == "" {
			s.t.Error("a token is asked for without the session")
		}
		say(m{"resultCode": "0", "tokenArray": []string{"token1"}})
	default:
		s.t.Errorf("unexpected request %s", r.URL.Path)
	}
}

// refuse answers a P2P setup like the real server does for a device it cannot
// open a direct connection to.
func (s *service) refuse() {
	buf := make([]byte, 2048)
	for {
		_, from, err := s.p2p.ReadFromUDP(buf)
		if err != nil {
			return
		}
		s.mu.Lock()
		s.setups++
		s.mu.Unlock()
		no := frameV3(OpTransforCtrl, 0, V3Mask{Is2BLen: true}, appendTLV(nil, attrResult, []byte{0, 0x10, 0x10, 0x12}))
		_, _ = s.p2p.WriteToUDP(no, from)
	}
}

func relayMessage(kind byte, code uint16, body []byte) []byte {
	head := []byte{relayMagic, kind}
	head = binary.BigEndian.AppendUint16(head, uint16(len(body)))
	head = append(head, 0, 0)
	return append(binary.BigEndian.AppendUint16(head, code), body...)
}

func (s *service) relay() {
	for {
		conn, err := s.tcp.Accept()
		if err != nil {
			return
		}
		go func() {
			defer conn.Close()
			head := make([]byte, 8)
			if _, err := io.ReadFull(conn, head); err != nil {
				return
			}
			body := make([]byte, binary.BigEndian.Uint16(head[2:]))
			_, _ = io.ReadFull(conn, body)
			size, n := binary.Uvarint(body[1:])
			address := string(body[1+n : 1+n+int(size)])
			s.mu.Lock()
			s.requests = append(s.requests, address)
			move, result, stream := s.moves > 0, s.result, s.stream
			if move {
				s.moves--
			}
			s.mu.Unlock()
			answer := []byte{1 << 3, result}
			switch {
			case move:
				answer = protoText(protoText([]byte{1 << 3, 1}, 5, "key1"), 7, address+"&moved=1")
			case result == 0:
				answer = protoText(answer, 4, "ssn1")
			}
			// the keepalive of the server comes at any moment
			_, _ = conn.Write(relayMessage(kindMessage, codeKeepaliveAsk, nil))
			_, _ = conn.Write(relayMessage(kindMessage, codeStreamAnswer, answer))
			if !move && result == 0 && stream != nil {
				stream(conn)
				_, _ = io.Copy(io.Discard, conn)
			}
		}()
	}
}

func packet(kind byte, seq uint16, marker bool, payload ...byte) []byte {
	b, _ := (&rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: kind, SequenceNumber: seq, Timestamp: uint32(seq) * 90, Marker: marker, SSRC: 7}, Payload: payload}).Marshal()
	return relayMessage(kindStream, 0, b)
}

func TestSignInRefusals(t *testing.T) {
	for code, reason := range map[int]string{1013: "auth", 1014: "auth", 1226: "auth", 1999: "auth", 1015: "captcha", 1011: "captcha", 1101: "captcha", 6002: "terminal"} {
		s, a := newService(t)
		s.code = code
		for range 3 {
			_, err := a.Streams(t.Context())
			var no *Refusal
			if !errors.As(err, &no) || no.Reason != reason || no.Code != code {
				t.Errorf("code %d: %v", code, err)
			}
		}
		// live view asks again and again: the account must not get locked by it
		if s.signIns != 1 {
			t.Errorf("code %d: %d sign-ins", code, s.signIns)
		}
	}
	s, a := newService(t)
	s.code = 500 // trouble of the service, not a wrong password
	_, err := a.Streams(t.Context())
	var no *Refusal
	if err == nil || errors.As(err, &no) {
		t.Errorf("code 500: %v", err)
	}
	if s.code = 200; a.refused != nil {
		t.Error("trouble of the service is remembered as a refusal")
	}
	if _, err = a.Streams(t.Context()); err != nil {
		t.Error(err)
	}
}

func TestSignInMovesOnlyWithinTheVendor(t *testing.T) {
	s, a := newService(t)
	s.code, s.area = otherRegion, "apiieu.hik-connect.com"
	if _, err := a.Streams(t.Context()); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(s.hosts, " "); got != "apiirus.hik-connectru.com apiieu.hik-connect.com" {
		t.Errorf("signed in at %s", got)
	}
	for _, area := range []string{"example.com", "hik-connect.com.example.com", "x.hik-connect.com:443@example.com", "", "a/b.hik-connect.com"} {
		s, a = newService(t)
		s.code, s.area = otherRegion, area
		if _, err := a.Streams(t.Context()); err == nil || len(s.hosts) != 1 {
			t.Errorf("%q: asked %v, %v", area, s.hosts, err)
		}
	}
}

func TestStreams(t *testing.T) {
	s, a := newService(t)
	s.expired = true
	got, err := a.Streams(t.Context())
	if err != nil {
		// the very first session is new, so its refusal is final
		if s.signIns != 1 {
			t.Fatal(err)
		}
	}
	a.current = &login{id: "h.x.1", base: a.base} // an older session is replaced once
	if got, err = a.Streams(t.Context()); err != nil || s.signIns != 2 {
		t.Fatal(err, s.signIns)
	}
	want := []Stream{
		{testSerial, "Gate", "DVR", 1, "main", true}, {testSerial, "Gate", "DVR", 1, "sub", true},
		{testSerial, "Recorder", "DVR", 2, "main", true}, {testSerial, "Recorder", "DVR", 2, "sub", true},
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("got %v", got)
	}
}

var (
	vps = []byte{0x40, 1, 0x0c, 1}
	sps = []byte{0x42, 1, 1, 1, 0x60, 0, 0, 3}
	pps = []byte{0x44, 1, 0xc0, 0x73}
)

func TestOpenFallsBackToTheRelay(t *testing.T) {
	s, a := newService(t)
	s.moves = 2
	s.stream = func(c net.Conn) {
		_, _ = c.Write(packet(typeVideo, 1, true, 0x02, 1, 9)) // the end of an older picture
		_, _ = c.Write(packet(112, 1, false, 0, 1, 2))
		_, _ = c.Write(packet(typePCMU, 5, true, 0xff, 0xfe, 0xfd))
		_, _ = c.Write(relayMessage(kindStream, 0, []byte("broken")))
		for i, p := range [][]byte{vps, sps, pps, {0x26, 1, 1}, {0x02, 1, 2}} {
			_, _ = c.Write(packet(typeVideo, uint16(2+i), i > 2, p...))
		}
	}
	began := time.Now()
	src, err := a.Open(t.Context(), testSerial, 2, true)
	if err != nil {
		t.Fatal(err)
	}
	// the P2P server has said no: nobody waits for the device any longer
	if took := time.Since(began); took > 3*time.Second {
		t.Errorf("opened after %v", took)
	}
	medias := src.GetMedias()
	if len(medias) != 2 || medias[0].Codecs[0].Name != core.CodecH265 || medias[1].Codecs[0].Name != core.CodecPCMU {
		t.Fatalf("medias %v", medias)
	}
	line := medias[0].Codecs[0].FmtpLine
	for _, set := range [][]byte{vps, sps, pps} {
		if !strings.Contains(line, base64.StdEncoding.EncodeToString(set)) {
			t.Errorf("%x is missing in %s", set, line)
		}
	}
	track, _ := src.GetTrack(medias[0], medias[0].Codecs[0])
	got := make(chan byte, 16)
	sender := core.NewSender(medias[0], medias[0].Codecs[0])
	sender.Handler = func(p *core.Packet) { got <- p.Payload[0] }
	sender.HandleRTP(track)
	go src.Start()
	for _, want := range []byte{0x40, 0x42, 0x44, 0x26, 0x02} { // the first picture is complete
		select {
		case b := <-got:
			if b != want {
				t.Fatalf("%x instead of %x", b, want)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("no packet")
		}
	}
	_ = src.Stop()

	last, _ := url.Parse(s.requests[len(s.requests)-1])
	q := last.Query()
	if len(s.requests) != 3 || q.Get("moved") != "1" || q.Get("dev") != testSerial || q.Get("chn") != "2" || q.Get("stream") != "2" || q.Get("ssn") != "token1" || q.Get("biz") != "4" {
		t.Errorf("asked %v", s.requests)
	}
	// the next connection does not try the direct way again
	src, err = a.Open(t.Context(), testSerial, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	_ = src.Stop()
	if s.setups != 1 || s.signIns != 1 {
		t.Errorf("%d P2P requests, %d sign-ins", s.setups, s.signIns)
	}
}

func TestOpenRefusals(t *testing.T) {
	s, a := newService(t)
	s.encrypted = 1
	if _, err := a.Open(t.Context(), testSerial, 1, false); !errors.Is(err, ErrEncrypted) || len(s.requests) != 0 {
		t.Errorf("encrypted: %v", err)
	}
	s.encrypted, s.result = 0, 106
	var none *NoStream
	if _, err := a.Open(t.Context(), testSerial, 1, false); !errors.As(err, &none) || none.Code != 106 {
		t.Errorf("refused: %v", err)
	}
	if _, err := a.Open(t.Context(), testSerial, 3, false); err == nil {
		t.Error("a channel the service does not know")
	}
	s.result, s.stream = 0, func(net.Conn) {}
	limit, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	if _, err := a.Open(limit, testSerial, 1, false); !errors.Is(err, ErrNoMedia) {
		t.Errorf("silent channel: %v", err)
	}
	s.stream = func(c net.Conn) { _, _ = c.Write(relayMessage(kindStream, 0, []byte{0, 0, 1, 0xba, 1, 2, 3})) }
	if _, err := a.Open(t.Context(), testSerial, 1, false); !errors.Is(err, ErrFormat) {
		t.Errorf("program stream: %v", err)
	}
	s.moves = 100
	if _, err := a.Open(t.Context(), testSerial, 1, false); err == nil {
		t.Error("sent from server to server without end")
	}
	stopped, stop := context.WithCancel(t.Context())
	s.moves, s.stream = 0, func(net.Conn) { stop() }
	if _, err := a.Open(stopped, testSerial, 1, false); !errors.Is(err, context.Canceled) {
		t.Errorf("stopped: %v", err)
	}
}

func TestRelayAddressMustBePublic(t *testing.T) {
	for _, address := range []string{"127.0.0.1:80", "192.168.1.1:80", "10.0.0.1:80", "169.254.169.254:80", "0.0.0.0:80", "224.0.0.1:80", "[::1]:80"} {
		if publicOnly(nil, "tcp4", address, nil) == nil {
			t.Errorf("%s is allowed", address)
		}
	}
	if err := publicOnly(nil, "tcp4", "8.8.8.8:8554", nil); err != nil {
		t.Error(err)
	}
	if conn, err := dialRelay(t.Context(), "127.0.0.1:9"); err == nil || !strings.Contains(err.Error(), "not public") {
		t.Errorf("dialled a local address: %v %v", conn, err)
	}
}

func TestParameterSets(t *testing.T) {
	avcSPS, avcPPS := []byte{0x67, 0x4d, 0, 0x1f, 1}, []byte{0x68, 0xee, 0x3c}
	group := func(head []byte, units ...[]byte) []byte {
		for _, u := range units {
			head = append(binary.BigEndian.AppendUint16(head, uint16(len(u))), u...)
		}
		return head
	}
	for name, c := range map[string]struct {
		codec string
		in    [][]byte
	}{
		"H.265":              {core.CodecH265, [][]byte{{0x02, 1, 7}, {0x28, 1, 7}, vps, sps, pps}},
		"H.265 in one":       {core.CodecH265, [][]byte{group([]byte{0x60, 1}, vps, sps, pps)}},
		"H.264":              {core.CodecH264, [][]byte{{0x61, 1, 7, 7, 7}, {0x68, 0xee}, avcSPS, {0x06, 5}, avcPPS}},
		"H.264 in one":       {core.CodecH264, [][]byte{group([]byte{0x78}, avcSPS, avcPPS)}},
		"H.264 without PPS":  {"", [][]byte{avcSPS, {0x65, 1}, {0x7c, 0x85, 1}}},
		"H.265 without VPS":  {"", [][]byte{{0x62, 1, 0x93}, {0x62, 1, 0x53}}},
		"cut group":          {"", [][]byte{{0x78, 0, 200, 0x67}, {0x60, 1, 0xff, 0xff, 0x40, 1}}},
		"nothing understood": {"", [][]byte{{0xff, 0xff}, {0, 0}}},
	} {
		sets := parameterSets{}
		got := ""
		for _, payload := range c.in {
			if codec := sets.add(payload); codec != nil {
				got = codec.Name
				if codec.PayloadType != typeVideo {
					t.Errorf("%s: type %d", name, codec.PayloadType)
				}
			}
		}
		if got != c.codec {
			t.Errorf("%s: %q", name, got)
		}
	}
}

func TestStreamInfoIsReadCarefully(t *testing.T) {
	whole := protoText(protoText([]byte{1 << 3, 0xda, 0x2f}, 5, "key"), 7, "ysproto://a:1/live")
	info, err := parseStreamInfo(whole)
	if err != nil || info.result != 6106 || info.key != "key" || info.address != "ysproto://a:1/live" {
		t.Errorf("%+v %v", info, err)
	}
	for _, bad := range [][]byte{{1<<3 | 2, 200}, {1<<3 | 5, 1, 2, 3, 4}, {0x80}, bytes.Repeat([]byte{0xff}, 30)} {
		if _, err := parseStreamInfo(bad); err == nil {
			t.Errorf("%x is accepted", bad)
		}
	}
}
