package main

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/rtsp"

	"vionvision.tech/hikvision-helper/hik"
)

type config struct {
	Brand    string `json:"brand"`
	Mode     string `json:"mode"` // "cloud", "lan" or "discover"
	Target   string `json:"target"`
	Username string `json:"username"`
	Password string `json:"password"`
	Port     int    `json:"port"`
	Server   string `json:"server"` // of the account's country; empty in older connections
}

var serial = regexp.MustCompile(`^[a-zA-Z0-9_-]{4,64}$`)

func text(s string, limit int) bool {
	return s != "" && len(s) <= limit && !strings.ContainsFunc(s, unicode.IsControl)
}

// valid repeats the checks of the plugin's form: the target decides where the
// credentials go.
func (c config) valid() bool {
	if c.Brand != "Hikvision" || !text(c.Username, 1016) || !text(c.Password, 2048) || c.Port < 1 || c.Port > 65535 {
		return false
	}
	if c.Server != "" && !hik.ValidServer(c.Server) {
		return false
	}
	switch c.Mode {
	case "discover":
		return true
	case "cloud":
		return serial.MatchString(c.Target)
	case "lan":
		ip, err := netip.ParseAddr(c.Target)
		return err == nil && ip.Is4() && ip.IsPrivate()
	}
	return false
}

var (
	errCodec   = errors.New("no H.264 or H.265 video")
	errNoVideo = errors.New("no video packets")
)

type device struct {
	config
	account *hik.Account
}

func newDevice(c config) *device {
	return &device{config: c, account: hik.NewAccount(c.Server, c.Username, c.Password)}
}

func (d *device) address(channel int, sub bool) string {
	quality := 1
	if sub {
		quality = 2
	}
	u := url.URL{
		Scheme: "rtsp",
		User:   url.UserPassword(d.Username, d.Password),
		Host:   fmt.Sprintf("%s:%d", d.Target, d.Port),
		Path:   fmt.Sprintf("/Streaming/Channels/%d0%d", channel, quality),
	}
	return u.String()
}

// open is the opener of a real device.
func (d *device) open(ctx context.Context, channel int, sub bool) (hik.Source, error) {
	if d.Mode == "cloud" {
		return d.account.Open(ctx, d.Target, channel, sub)
	}
	client := rtsp.NewClient(d.address(channel, sub))
	client.UserAgent = "VION"
	// the client knows no context, but a closed connection ends its wait
	type result struct{ err error }
	done := make(chan result, 1)
	go func() {
		err := client.Dial()
		if err == nil {
			err = client.Describe()
		}
		done <- result{err}
	}()
	select {
	case r := <-done:
		if r.err != nil {
			_ = client.Stop()
			return nil, r.err
		}
		return client, nil
	case <-ctx.Done():
		go func() {
			<-done
			_ = client.Stop()
		}()
		return nil, ctx.Err()
	}
}

func video(s hik.Source) (*core.Media, *core.Codec) {
	for _, media := range s.GetMedias() {
		if media.Kind != core.KindVideo || media.Direction != core.DirectionRecvonly {
			continue
		}
		for _, codec := range media.Codecs {
			if codec.Name == core.CodecH264 || codec.Name == core.CodecH265 {
				return media, codec
			}
		}
	}
	return nil, nil
}

// check waits for the first video packet and names its format.
func check(ctx context.Context, open opener, channel int, sub bool) (string, error) {
	src, err := open(ctx, channel, sub)
	if err != nil {
		return "", err
	}
	defer src.Stop()
	media, codec := video(src)
	if codec == nil {
		return "", errCodec
	}
	track, err := src.GetTrack(media, codec)
	if err != nil {
		return "", err
	}
	arrived := make(chan struct{})
	var seen atomic.Bool
	sender := core.NewSender(media, codec)
	sender.Handler = func(*core.Packet) {
		if seen.CompareAndSwap(false, true) {
			close(arrived)
		}
	}
	sender.HandleRTP(track)
	ended := make(chan error, 1)
	go func() { ended <- src.Start() }()
	limit := time.NewTimer(10 * time.Second)
	defer limit.Stop()
	select {
	case <-arrived:
		if codec.Name == core.CodecH265 {
			return "H265", nil
		}
		return "H264", nil
	case <-ended:
		return "", errNoVideo
	case <-limit.C:
		return "", errNoVideo
	case <-ctx.Done():
		return "", errNoVideo
	}
}
