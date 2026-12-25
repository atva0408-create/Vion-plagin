package hik

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/pion/rtp"
)

// The relay passes on the device's own RTP packets: video as type 96, G.711
// sound as its standard types, and data of the vendor as 112.
const (
	typePCMU  = 0
	typePCMA  = 8
	typeVideo = 96

	firstIn = 8 * time.Second        // for the first packet of an opened stream
	soundIn = 600 * time.Millisecond // how long to look for sound
)

// ErrFormat tells that a device sends video in a container not read here.
var ErrFormat = errors.New("hik: unknown video format")

// relayed is a channel received through the vendor's relay.
type relayed struct {
	core.Connection
	session *relaySession
	held    []*rtp.Packet // read while the format was looked for
}

func (a *Account) openRelayed(ctx context.Context, serial string, channel int, sub bool) (Source, error) {
	var address string
	err := a.signed(ctx, func(in *login) error {
		entry, err := a.relayEntry(ctx, in, serial, channel)
		if err != nil {
			return err
		}
		token, err := a.relayToken(ctx, in)
		if err != nil {
			return err
		}
		address = entry.address(serial, channel, sub, token)
		return nil
	})
	if err != nil {
		return nil, err
	}
	s, err := openRelay(ctx, address)
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = s.close() })
	p := &relayed{session: s}
	p.Connection = core.Connection{ID: core.NewID(), FormatName: "hik", Protocol: "tcp", Transport: closing(s.close)}
	err = p.probe()
	if !stop() && err == nil {
		err = ctx.Err()
	}
	if err != nil {
		_ = s.close()
		switch ctx.Err() {
		case nil:
		case context.DeadlineExceeded:
			err = ErrNoMedia // the relay opened the stream and nothing usable came
		default:
			err = ctx.Err()
		}
		return nil, err
	}
	return p, nil
}

type closing func() error

func (c closing) Close() error { return c() }

func (p *relayed) read(limit time.Duration) (*rtp.Packet, error) {
	for {
		body, err := p.session.media(limit)
		if err != nil {
			return nil, err
		}
		if bytes.HasPrefix(body, []byte{0, 0, 1, 0xba}) {
			return nil, ErrFormat // MPEG program stream
		}
		packet := &rtp.Packet{}
		if packet.Unmarshal(body) != nil || packet.Version != 2 || len(packet.Payload) < 2 {
			continue // one broken packet does not end the view
		}
		return packet, nil
	}
}

// probe reads until the parameter sets of the video have passed, and a little
// longer for sound. Video is held from the first set on, so that nothing of the
// first picture is lost.
func (p *relayed) probe() error {
	var video, sound *core.Codec
	sets := parameterSets{}
	started := time.Now()
	for video == nil || (sound == nil && time.Since(started) < soundIn) {
		packet, err := p.read(firstIn)
		if err != nil {
			return err
		}
		switch packet.PayloadType {
		case typePCMU:
			sound = &core.Codec{Name: core.CodecPCMU, ClockRate: 8000, PayloadType: typePCMU}
		case typePCMA:
			sound = &core.Codec{Name: core.CodecPCMA, ClockRate: 8000, PayloadType: typePCMA}
		case typeVideo:
			if video == nil {
				video = sets.add(packet.Payload)
			}
			if len(sets.seen) > 0 {
				p.held = append(p.held, packet)
			}
			if len(p.held) > 20000 {
				return ErrFormat // sets that never become complete
			}
		}
	}
	p.Medias = []*core.Media{{Kind: core.KindVideo, Direction: core.DirectionRecvonly, Codecs: []*core.Codec{video}}}
	if sound != nil {
		p.Medias = append(p.Medias, &core.Media{Kind: core.KindAudio, Direction: core.DirectionRecvonly, Codecs: []*core.Codec{sound}})
	}
	return nil
}

func (p *relayed) Start() error {
	held := p.held
	p.held = nil
	for _, packet := range held {
		p.pass(packet)
	}
	for {
		packet, err := p.read(silence)
		if err != nil {
			return err
		}
		p.pass(packet)
	}
}

func (p *relayed) pass(packet *rtp.Packet) {
	for _, receiver := range p.Receivers {
		if receiver.Codec.PayloadType == packet.PayloadType {
			receiver.WriteRTP(packet)
			return
		}
	}
}

// parameterSets collects what an RTSP client has to know before the first
// picture and tells H.264 from H.265 by it.
type parameterSets struct {
	seen map[byte][]byte
	hevc bool
}

func (s *parameterSets) add(payload []byte) *core.Codec {
	if s.seen == nil {
		s.seen = map[byte][]byte{}
	}
	hevc := (payload[0] >> 1) & 0x3f
	avc := payload[0] & 0x1f
	unknown := len(s.seen) == 0
	switch {
	case payload[0]&0x80 != 0:
		return nil
	case hevc == h265.NALUTypeVPS && payload[1] == 1 && unknown:
		s.hevc = true
	case hevc == 48 && payload[1] == 1 && (unknown || s.hevc): // several in one packet
		return s.each(payload[2:])
	case avc == 24 && (unknown || !s.hevc):
		return s.each(payload[1:])
	case avc == h264.NALUTypeSPS && unknown:
	case unknown:
		return nil
	}
	kind := avc
	if s.hevc {
		kind = hevc
	}
	if (s.hevc && (kind < h265.NALUTypeVPS || kind > h265.NALUTypePPS)) || (!s.hevc && kind != h264.NALUTypeSPS && kind != h264.NALUTypePPS) {
		return nil
	}
	s.seen[kind] = append(binary.BigEndian.AppendUint32(nil, uint32(len(payload))), payload...)
	return s.codec()
}

func (s *parameterSets) each(b []byte) *core.Codec {
	var out *core.Codec
	for len(b) > 2 {
		size := int(binary.BigEndian.Uint16(b))
		b = b[2:]
		if size < 2 || size > len(b) {
			break
		}
		if c := s.add(b[:size]); c != nil {
			out = c
		}
		b = b[size:]
	}
	return out
}

func (s *parameterSets) codec() *core.Codec {
	order, describe := []byte{h264.NALUTypeSPS, h264.NALUTypePPS}, h264.AVCCToCodec
	if s.hevc {
		order, describe = []byte{h265.NALUTypeVPS, h265.NALUTypeSPS, h265.NALUTypePPS}, h265.AVCCToCodec
	}
	var all []byte
	for _, kind := range order {
		if s.seen[kind] == nil {
			return nil
		}
		all = append(all, s.seen[kind]...)
	}
	codec := describe(all)
	codec.PayloadType = typeVideo
	return codec
}
