package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/rtsp"
	"github.com/pion/rtp"

	"vionvision.tech/hikvision-helper/hik"
)

func TestOnlyTheVendorAndTheLocalNetworkGetCredentials(t *testing.T) {
	base := config{Brand: "Hikvision", Mode: "lan", Target: "192.168.1.64", Username: "admin", Password: " p@ss ", Port: 554}
	with := func(change func(*config)) config { c := base; change(&c); return c }
	for name, c := range map[string]config{
		"local network":       base,
		"cloud":               with(func(c *config) { c.Mode, c.Target, c.Server = "cloud", "L12345678", "apiirus.hik-connectru.com" }),
		"older connection":    with(func(c *config) { c.Mode, c.Target = "cloud", "L12345678" }),
		"search":              with(func(c *config) { c.Mode, c.Target, c.Server = "discover", "", "apiieu.hik-connect.com" }),
		"long name, Cyrillic": with(func(c *config) { c.Username = strings.Repeat("я", 254) }),
	} {
		if !c.valid() {
			t.Errorf("%s is refused", name)
		}
	}
	for name, change := range map[string]func(*config){
		"other brand":    func(c *config) { c.Brand = "Dahua" },
		"loopback":       func(c *config) { c.Target = "127.0.0.1" },
		"internet":       func(c *config) { c.Target = "8.8.8.8" },
		"link-local":     func(c *config) { c.Target = "169.254.169.254" },
		"name":           func(c *config) { c.Target = "camera.local" },
		"with a path":    func(c *config) { c.Target = "192.168.1.1/x" },
		"port":           func(c *config) { c.Port = 0 },
		"no password":    func(c *config) { c.Password = "" },
		"line break":     func(c *config) { c.Username = "a\r\nb" },
		"foreign server": func(c *config) { c.Mode, c.Server = "discover", "example.com" },
		"look-alike":     func(c *config) { c.Mode, c.Server = "discover", "apiieu.hik-connect.com.example.com" },
		"server path":    func(c *config) { c.Mode, c.Server = "discover", "example.com/x.hik-connect.com" },
		"serial":         func(c *config) { c.Mode, c.Target = "cloud", "../../x" },
		"unknown mode":   func(c *config) { c.Mode = "wan" },
	} {
		if with(change).valid() {
			t.Errorf("%s is accepted", name)
		}
	}
}

func TestReasons(t *testing.T) {
	for want, err := range map[string]error{
		"captcha":    &hik.Refusal{Reason: "captcha", Code: 1015},
		"video":      &hik.NoStream{Code: 6106},
		"encrypted":  hik.ErrEncrypted,
		"codec":      hik.ErrFormat,
		"timeout":    context.DeadlineExceeded,
		"auth":       errors.New("wrong user/pass"),
		"connection": errors.New("dial tcp 192.168.1.5:554: refused"),
	} {
		got := failure(3, err)
		if got.ID != 3 || got.Error != want {
			t.Errorf("%v: %+v", err, got)
		}
		if text, _ := json.Marshal(got); strings.Contains(string(text), "192.168") {
			t.Errorf("an address leaves the helper: %s", text)
		}
	}
	if failure(1, &hik.Refusal{Reason: "auth", Code: 1226}).Code != 1226 || failure(1, &hik.NoStream{Code: 6106}).Code != 6106 {
		t.Error("the number of the service is lost")
	}
}

// screen is a camera that sends a packet every few milliseconds.
type screen struct {
	core.Connection
	stopped chan struct{}
}

func newScreen(names ...string) *screen {
	s := &screen{stopped: make(chan struct{})}
	for i, name := range names {
		codec := &core.Codec{Name: name, ClockRate: 90000, PayloadType: byte(96 + i)}
		s.Medias = append(s.Medias, &core.Media{Kind: core.GetKind(name), Direction: core.DirectionRecvonly, Codecs: []*core.Codec{codec}})
	}
	return s
}

func (s *screen) Start() error {
	for seq := uint16(0); ; seq++ {
		select {
		case <-s.stopped:
			return io.EOF
		case <-time.After(5 * time.Millisecond):
		}
		for _, r := range s.Receivers {
			r.WriteRTP(&rtp.Packet{Header: rtp.Header{SequenceNumber: seq, Marker: true}, Payload: []byte{0x65, 1, 2}})
		}
	}
}

func (s *screen) Stop() error {
	select {
	case <-s.stopped:
	default:
		close(s.stopped)
	}
	return s.Connection.Stop()
}

// view connects like the video server of VION does and waits for a packet.
func view(address string) (*rtsp.Conn, chan struct{}, error) {
	client := rtsp.NewClient(address)
	if err := client.Dial(); err != nil {
		return nil, nil, err
	}
	if err := client.Describe(); err != nil {
		return nil, nil, err
	}
	media := client.Medias[0]
	track, err := client.GetTrack(media, media.Codecs[0])
	if err != nil {
		return nil, nil, err
	}
	sender := core.NewSender(media, media.Codecs[0])
	got := make(chan struct{}, 1)
	sender.Handler = func(*core.Packet) {
		select {
		case got <- struct{}{}:
		default:
		}
	}
	sender.HandleRTP(track)
	ended := make(chan struct{})
	go func() {
		_ = client.Start()
		close(ended)
	}()
	select {
	case <-got:
		return client, ended, nil
	case <-ended:
		return nil, nil, io.EOF
	case <-time.After(3 * time.Second):
		return nil, nil, errors.New("no packets")
	}
}

func wait(t *testing.T, what string, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(3 * time.Second):
		t.Fatal(what + " does not happen")
	}
}

func TestAddressWorksOnceAndEndsWithItsChannel(t *testing.T) {
	var opened []*screen
	r, err := newRelay(t.Context(), func(_ context.Context, channel int, _ bool) (hik.Source, error) {
		if channel == 9 {
			return nil, errors.New("absent")
		}
		s := newScreen(core.CodecH264, core.CodecPCMA)
		opened = append(opened, s)
		return s, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer r.close()

	address := r.issue(1, false)
	_, ended, err := view(address)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = view(address); err == nil {
		t.Error("an address works twice")
	}
	u, _ := url.Parse(address)
	u.Path = "/" + strings.Repeat("0", 48)
	if _, _, err = view(u.String()); err == nil {
		t.Error("a guessed address works")
	}
	if _, _, err = view(r.issue(9, false)); err == nil {
		t.Error("an absent channel is shown")
	}
	if len(opened) != 1 {
		t.Errorf("%d connections to the device", len(opened))
	}

	other, _, err := view(r.issue(2, true))
	if err != nil {
		t.Fatal(err)
	}
	pending := r.issue(1, false)
	r.drop(1)
	wait(t, "the end of the view", ended)
	wait(t, "the end of the device's connection", opened[0].stopped)
	if _, _, err = view(pending); err == nil {
		t.Error("an address outlives its channel")
	}
	select {
	case <-opened[1].stopped:
		t.Error("another channel ended too")
	default:
	}
	_ = other.Stop() // a viewer who leaves frees the device
	wait(t, "the end of the second connection", opened[1].stopped)

	late := r.issue(3, false)
	r.mu.Lock()
	for key, ticket := range r.tickets {
		ticket.until = time.Now().Add(-time.Second)
		r.tickets[key] = ticket
	}
	r.mu.Unlock()
	if _, _, err = view(late); err == nil {
		t.Error("an old address works")
	}
	for range maxTickets + 5 {
		r.issue(4, false)
	}
	if len(r.tickets) > maxTickets {
		t.Errorf("%d addresses are kept", len(r.tickets))
	}
}

func TestCheckNamesTheFormat(t *testing.T) {
	open := func(s *screen) opener {
		return func(context.Context, int, bool) (hik.Source, error) { return s, nil }
	}
	for codec, want := range map[string]string{core.CodecH264: "H264", core.CodecH265: "H265"} {
		s := newScreen(codec)
		if got, err := check(t.Context(), open(s), 1, false); got != want || err != nil {
			t.Errorf("%s: %s %v", codec, got, err)
		}
		wait(t, "the end of the check's connection", s.stopped)
	}
	if _, err := check(t.Context(), open(newScreen(core.CodecJPEG)), 1, false); !errors.Is(err, errCodec) {
		t.Error(err)
	}
	silent := newScreen(core.CodecH264)
	limit, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	close(silent.stopped)
	if _, err := check(limit, open(silent), 1, false); !errors.Is(err, errNoVideo) {
		t.Error(err)
	}
}

func TestConversation(t *testing.T) {
	in, ask := io.Pipe()
	answers, out := io.Pipe()
	ended := make(chan struct{})
	go func() {
		run(in, out)
		close(ended)
	}()
	lines := bufio.NewScanner(answers)
	say := func(line string) string {
		_, _ = io.WriteString(ask, line+"\n")
		if !strings.HasPrefix(line, `{"id"`) && line != "zzz" {
			return ""
		}
		lines.Scan()
		return lines.Text()
	}
	say(`{"brand":"Hikvision","mode":"lan","target":"192.168.255.254","username":"u","password":"p","port":1}`)
	if got := say(`{"id":1,"channel":0}`); got != `{"id":1,"error":"input"}` {
		t.Error(got)
	}
	if got := say(`{"id":2,"channel":1,"revoke":true}`); got != `{"id":2}` {
		t.Error(got)
	}
	if got := say("zzz"); got != `{"id":0,"error":"input"}` {
		t.Error(got)
	}
	if got := say(`{"id":3,"channel":1,"sub":true}`); !strings.HasPrefix(got, `{"id":3,"url":"rtsp://127.0.0.1:`) {
		t.Error(got)
	}
	_ = ask.Close() // the plugin is gone
	wait(t, "the end of the helper", ended)

	var b strings.Builder
	run(strings.NewReader("zzz\n"), &b)
	if b.String() != "{\"id\":0,\"error\":\"input\"}\n" {
		t.Error(b.String())
	}
}
