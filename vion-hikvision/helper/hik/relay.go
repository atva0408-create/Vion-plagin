package hik

// Video through the vendor's relay (VTM and VTDU servers), the way the
// Hik-Connect app takes when a device cannot be reached directly. The framing
// follows pyezvizapi (Apache-2.0, Renier Moorcroft), rewritten in Go for
// live view only; see LICENSE-pyezvizapi.
//
// A connection is TCP. Both sides send messages with an 8-byte header: 0x24,
// kind, length, sequence and code, all big-endian. A request for a stream is
// answered with the address of the server that has it, or with the stream.

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"
)

const (
	relayMagic   = 0x24
	relayVersion = "v3.6.3.20221124"

	kindMessage = 0x00
	kindStream  = 0x01

	codeKeepaliveAsk    = 0x132
	codeKeepaliveAnswer = 0x133
	codeStreamAsk       = 0x13B
	codeStreamAnswer    = 0x13C

	relayStep      = 8 * time.Second
	relayKeepalive = 5 * time.Second
	maxMoves       = 3
)

// NoStream is the relay's refusal to show a channel: a free port of a recorder,
// a camera switched off, too many viewers.
type NoStream struct{ Code int }

func (e *NoStream) Error() string { return fmt.Sprintf("hik: the relay has no stream: %d", e.Code) }

type relaySession struct {
	conn   net.Conn
	reader *bufio.Reader
	ssn    string

	writing  sync.Mutex
	sequence uint16
	once     sync.Once
	done     chan struct{}
}

type relayEntry struct {
	host  string
	port  int
	extra string // parameters the service wants back in the request
}

func (a *Account) relayEntry(ctx context.Context, in *login, serial string, channel int) (*relayEntry, error) {
	var found *relayEntry
	err := a.pages(ctx, in, "VTM", func(raw json.RawMessage) (bool, error) {
		var out struct {
			Resources []struct {
				ID     string `json:"resourceId"`
				Serial string `json:"deviceSerial"`
				Index  any    `json:"localIndex"` // text or number
				Extra  string `json:"streamBizUrl"`
			} `json:"resourceInfos"`
			VTM map[string]struct {
				IP     string `json:"externalIp"`
				Domain string `json:"domain"`
				Port   int    `json:"port"`
			} `json:"VTM"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			return false, errors.New("hik: relay entry is not readable")
		}
		for _, r := range out.Resources {
			if r.Serial != serial || fmt.Sprint(r.Index) != strconv.Itoa(channel) {
				continue
			}
			v := out.VTM[r.ID]
			if v.IP == "" {
				v.IP = v.Domain
			}
			if v.IP != "" && v.Port > 0 {
				found = &relayEntry{v.IP, v.Port, r.Extra}
				return true, nil
			}
		}
		return false, nil
	})
	if err == nil && found == nil {
		err = errors.New("hik: the service has no relay for the channel")
	}
	return found, err
}

func (a *Account) relayToken(ctx context.Context, in *login) (string, error) {
	var out struct {
		Code   string   `json:"resultCode"`
		Tokens []string `json:"tokenArray"`
	}
	form := url.Values{"sessionId": {in.id}, "count": {"1"}}
	if err := a.call(ctx, http.MethodPost, in.base+"/api/user/token/get", in.id, form, &out); err != nil {
		return "", err
	}
	if len(out.Tokens) == 0 {
		code, _ := strconv.Atoi(out.Code)
		return "", errRejected{code}
	}
	return out.Tokens[0], nil
}

func (e relayEntry) address(serial string, channel int, sub bool, token string) string {
	extra := e.extra
	if u, err := url.Parse(extra); err == nil && u.RawQuery != "" {
		extra = u.RawQuery
	}
	q, _ := url.ParseQuery(extra)
	stream := "1"
	if sub {
		stream = "2"
	}
	for key, value := range map[string]string{
		"dev": serial, "chn": strconv.Itoa(channel), "stream": stream, "cln": channelType, "isp": "0", "auth": "1",
		"ssn": token, "vip": "0", "timestamp": strconv.FormatInt(time.Now().UnixMilli(), 10),
	} {
		q.Set(key, value)
	}
	return "ysproto://" + net.JoinHostPort(e.host, strconv.Itoa(e.port)) + "/live?" + q.Encode()
}

// dialRelay reaches servers of the internet only: the address comes from
// outside and must not lead into the local network.
var dialRelay = func(ctx context.Context, address string) (net.Conn, error) {
	d := net.Dialer{Timeout: relayStep, ControlContext: publicOnly}
	return d.DialContext(ctx, "tcp4", address)
}

func openRelay(ctx context.Context, address string) (*relaySession, error) {
	key := ""
	for range maxMoves + 1 {
		u, err := url.Parse(address)
		if err != nil || u.Scheme != "ysproto" || u.Port() == "" {
			return nil, errors.New("hik: relay address is not readable")
		}
		conn, err := dialRelay(ctx, u.Host)
		if err != nil {
			return nil, fmt.Errorf("hik: relay: %w", err)
		}
		s := &relaySession{conn: conn, reader: bufio.NewReaderSize(conn, 64<<10), done: make(chan struct{})}
		stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
		info, err := s.ask(address, key)
		if !stop() || err != nil {
			_ = s.close()
			if ctx.Err() != nil {
				err = ctx.Err()
			}
			return nil, err
		}
		if info.result == 0 {
			s.ssn = info.ssn
			go s.keepalive()
			return s, nil
		}
		_ = s.close()
		if info.address == "" || info.key == "" {
			return nil, &NoStream{int(info.result)}
		}
		address, key = info.address, info.key
	}
	return nil, errors.New("hik: the relay sends from one server to another")
}

type streamInfo struct {
	result            uint64
	ssn, key, address string
}

func (s *relaySession) ask(address, key string) (*streamInfo, error) {
	_ = s.conn.SetReadDeadline(time.Now().Add(relayStep))
	body := protoText(nil, 1, address)
	if key != "" {
		body = protoText(body, 2, key)
	}
	body = protoText(body, 3, relayVersion)
	body = append(body, 4<<3, 0)
	body = protoText(body, 6, relayVersion)
	if err := s.send(codeStreamAsk, body); err != nil {
		return nil, err
	}
	for range 20 {
		_, code, answer, err := s.read()
		if err != nil {
			return nil, err
		}
		if code == codeStreamAnswer {
			return parseStreamInfo(answer)
		}
	}
	return nil, errors.New("hik: the relay does not answer the request")
}

func (s *relaySession) send(code uint16, body []byte) error {
	if len(body) > 0xffff {
		return errors.New("hik: relay message is too long")
	}
	s.writing.Lock()
	defer s.writing.Unlock()
	packet := []byte{relayMagic, kindMessage}
	packet = binary.BigEndian.AppendUint16(packet, uint16(len(body)))
	packet = binary.BigEndian.AppendUint16(packet, s.sequence)
	packet = binary.BigEndian.AppendUint16(packet, code)
	s.sequence++
	_ = s.conn.SetWriteDeadline(time.Now().Add(relayStep))
	_, err := s.conn.Write(append(packet, body...))
	return err
}

func (s *relaySession) read() (kind byte, code uint16, body []byte, err error) {
	var head [8]byte
	if _, err = io.ReadFull(s.reader, head[:]); err != nil {
		return
	}
	if head[0] != relayMagic {
		return 0, 0, nil, errors.New("hik: relay message is not readable")
	}
	body = make([]byte, binary.BigEndian.Uint16(head[2:]))
	_, err = io.ReadFull(s.reader, body)
	return head[1], binary.BigEndian.Uint16(head[6:]), body, err
}

// media returns the next piece of the stream.
func (s *relaySession) media(limit time.Duration) ([]byte, error) {
	for {
		_ = s.conn.SetReadDeadline(time.Now().Add(limit))
		kind, code, body, err := s.read()
		switch {
		case err != nil:
			var late net.Error
			if errors.As(err, &late) && late.Timeout() {
				err = ErrNoMedia
			}
			return nil, err
		case code == codeKeepaliveAsk:
			_ = s.send(codeKeepaliveAnswer, protoText(nil, 1, s.ssn))
		case kind == kindStream && len(body) > 0:
			return body, nil
		}
	}
}

func (s *relaySession) keepalive() {
	tick := time.NewTicker(relayKeepalive)
	defer tick.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-tick.C:
			if s.send(codeKeepaliveAsk, protoText(nil, 1, s.ssn)) != nil {
				_ = s.close()
				return
			}
		}
	}
}

func (s *relaySession) close() error {
	s.once.Do(func() {
		close(s.done)
		_ = s.conn.Close()
	})
	return nil
}

func protoText(b []byte, field byte, text string) []byte {
	b = append(b, field<<3|2)
	b = binary.AppendUvarint(b, uint64(len(text)))
	return append(b, text...)
}

func parseStreamInfo(b []byte) (*streamInfo, error) {
	bad := errors.New("hik: relay answer is not readable")
	out := &streamInfo{}
	for len(b) > 0 {
		tag, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, bad
		}
		b = b[n:]
		value, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, bad
		}
		b = b[n:]
		switch tag & 7 {
		case 0:
			if tag>>3 == 1 {
				out.result = value
			}
		case 2:
			if value > uint64(len(b)) {
				return nil, bad
			}
			text := string(b[:value])
			b = b[value:]
			switch tag >> 3 {
			case 4:
				out.ssn = text
			case 5:
				out.key = text
			case 7:
				out.address = text
			}
		default:
			return nil, bad
		}
	}
	return out, nil
}
