package hik

import (
	"context"
	"errors"
	"fmt"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/h264"
	"github.com/AlexxIT/go2rtc/pkg/h264/annexb"
	"github.com/AlexxIT/go2rtc/pkg/h265"
	"github.com/pion/rtp"
)

// direct is a channel received from the device itself.
type direct struct {
	core.Connection
	session *session
}

func (a *Account) openDirect(ctx context.Context, serial string, channel int, sub bool) (Source, error) {
	var cfg sessionConfig
	err := a.signed(ctx, func(in *login) error {
		p2p, err := a.p2pConfig(ctx, in, serial)
		if err != nil {
			return err
		}
		secret, err := a.p2pSecret(ctx, in)
		if err != nil {
			return err
		}
		cfg = sessionConfig{
			deviceSerial:     serial,
			devicePublicIP:   p2p.wanIP,
			devicePublicPort: p2p.netStreamPort,
			p2pServers:       p2p.servers,
			p2pKey:           secret.key,
			p2pLinkKey:       []byte(p2p.secretKey[:32]),
			p2pKeyVersion:    p2p.keyVersion,
			p2pKeySaltIndex:  secret.saltIndex,
			p2pKeySaltVer:    secret.saltVer,
			userID:           userID(in.id),
			clientID:         randomClientID(),
			channelNo:        channel,
			streamType:       1,
		}
		if sub {
			cfg.streamType = 2
		}
		if cfg.devicePublicIP == "" {
			cfg.devicePublicIP = p2p.netIP
		}
		if len(cfg.p2pServers) == 0 {
			cfg.p2pServers = secret.servers
		}
		if len(cfg.p2pServers) == 0 {
			return errNoP2P
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s, err := newSession(cfg)
	if err != nil {
		return nil, err
	}
	var medias []*core.Media
	if err = s.start(ctx); err == nil {
		medias, err = probe(ctx, s)
	}
	if err != nil {
		_ = s.close()
		return nil, err
	}
	return &direct{
		Connection: core.Connection{ID: core.NewID(), FormatName: "hik", Protocol: "udp", Medias: medias, Transport: closer{s}},
		session:    s,
	}, nil
}

type closer struct{ *session }

func (c closer) Close() error { return c.session.close() }

// probe reads until every parameter set of the video has passed. They arrive as
// separate frames, and an RTSP client needs all of them in the description.
func probe(ctx context.Context, s *session) ([]*core.Media, error) {
	sets := map[byte][]byte{}
	joined := func(types ...byte) []byte {
		var buf []byte
		for _, t := range types {
			if sets[t] == nil {
				return nil
			}
			buf = append(buf, sets[t]...)
		}
		return buf
	}
	var video *core.Codec
	for video == nil {
		f, err := s.readFrame(ctx)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				err = ErrNoMedia // connected, yet nothing usable came in time
			}
			return nil, fmt.Errorf("hik: probe: %w", err)
		}
		if len(f.Payload) < 6 {
			continue
		}
		buf := annexb.EncodeToAVCC(f.Payload)
		if len(buf) < 5 {
			continue
		}
		switch f.Codec {
		case CodecH265:
			sets[h265.NALUType(buf)] = buf
			if ps := joined(h265.NALUTypeVPS, h265.NALUTypeSPS, h265.NALUTypePPS); ps != nil {
				video = h265.AVCCToCodec(ps)
			}
		case CodecH264:
			sets[h264.NALUType(buf)] = buf
			if ps := joined(h264.NALUTypeSPS, h264.NALUTypePPS); ps != nil {
				video = h264.AVCCToCodec(ps)
			}
		}
	}
	return []*core.Media{
		{Kind: core.KindVideo, Direction: core.DirectionRecvonly, Codecs: []*core.Codec{video}},
		// Announced without a look: a channel without a microphone sends nothing here.
		{Kind: core.KindAudio, Direction: core.DirectionRecvonly, Codecs: []*core.Codec{{Name: core.CodecPCMA, ClockRate: 8000, PayloadType: 8}}},
	}, nil
}

// Start passes frames on until the device stops sending or Stop is called.
func (p *direct) Start() error {
	for {
		f, err := p.session.readFrame(context.Background())
		if err != nil {
			return err
		}
		name, payload := core.CodecPCMA, f.Payload
		switch f.Codec {
		case CodecH265:
			name, payload = core.CodecH265, annexb.EncodeToAVCC(f.Payload)
		case CodecH264:
			name, payload = core.CodecH264, annexb.EncodeToAVCC(f.Payload)
		}
		for _, receiver := range p.Receivers {
			if receiver.Codec.Name == name {
				receiver.WriteRTP(&core.Packet{Header: rtp.Header{Timestamp: f.Timestamp, SequenceNumber: uint16(f.FrameNo)}, Payload: payload})
				break
			}
		}
	}
}
