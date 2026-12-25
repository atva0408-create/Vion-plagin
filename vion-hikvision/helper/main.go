// Command hikvision-helper brings the video of Hikvision devices to the plugin:
// through a Hik-Connect account, directly or over the vendor's relay, or over
// RTSP in the local network. It answers on stdout what it is asked on stdin, one JSON object per
// line, and serves video on a loopback RTSP port against one-time addresses.
//
// The first line is the connection. Everything stays in memory: no files, no
// arguments, and nothing about the account is written anywhere.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	"vionvision.tech/hikvision-helper/hik"
)

const (
	replyIn   = 22 * time.Second // the plugin waits 24
	maxLine   = 16 << 10
	maxProbes = 32 // the plugin has at most so many questions open
)

type request struct {
	ID      int  `json:"id"`
	Channel int  `json:"channel"`
	Sub     bool `json:"sub"`
	Probe   bool `json:"probe"`
	Revoke  bool `json:"revoke"`
}

type answer struct {
	ID      int          `json:"id"`
	URL     string       `json:"url,omitempty"`
	Codec   string       `json:"codec,omitempty"`
	Error   string       `json:"error,omitempty"`
	Code    int          `json:"code,omitempty"`
	Streams []hik.Stream `json:"streams,omitempty"`
}

var errInput = errors.New("input")

// failure turns an error into a reason the plugin has words for. The error
// itself stays here: it may name the device or its address.
func failure(id int, err error) answer {
	out := answer{ID: id, Error: "connection"}
	var no *hik.Refusal
	var none *hik.NoStream
	switch {
	case errors.Is(err, errInput):
		out.Error = "input"
	case errors.As(err, &no):
		out.Error, out.Code = no.Reason, no.Code
	case errors.As(err, &none):
		out.Error, out.Code = "video", none.Code
	case errors.Is(err, hik.ErrEncrypted):
		out.Error = "encrypted"
	case errors.Is(err, errCodec), errors.Is(err, hik.ErrFormat):
		out.Error = "codec"
	case errors.Is(err, hik.ErrNoMedia), errors.Is(err, errNoVideo):
		out.Error = "video"
	case errors.Is(err, context.DeadlineExceeded):
		out.Error = "timeout"
	case strings.Contains(err.Error(), "user/pass"):
		out.Error = "auth" // go2rtc's RTSP client has no typed error for it
	}
	return out
}

func main() {
	run(os.Stdin, os.Stdout)
}

func run(in io.Reader, stdout io.Writer) {
	ctx, stop := context.WithCancel(context.Background())
	defer stop()

	var writing sync.Mutex
	out := json.NewEncoder(stdout)
	say := func(a answer) {
		writing.Lock()
		defer writing.Unlock()
		if out.Encode(a) != nil {
			stop()
		}
	}

	lines := bufio.NewScanner(in)
	lines.Buffer(nil, maxLine)
	var cfg config
	if !lines.Scan() || json.Unmarshal(lines.Bytes(), &cfg) != nil || !cfg.valid() {
		say(answer{Error: "input"})
		return
	}
	// The plugin closing stdin ends everything, a search included.
	asked := make(chan []byte)
	go func() {
		defer stop()
		for lines.Scan() {
			select {
			case asked <- append([]byte(nil), lines.Bytes()...):
			case <-ctx.Done():
				return
			}
		}
	}()

	dev := newDevice(cfg)
	if cfg.Mode == "discover" {
		limit, cancel := context.WithTimeout(ctx, replyIn)
		defer cancel()
		streams, err := dev.account.Streams(limit)
		if err != nil {
			say(failure(0, err))
			return
		}
		say(answer{Streams: streams})
		return
	}

	relay, err := newRelay(ctx, dev.open)
	if err != nil {
		say(answer{Error: "bridge"})
		return
	}
	defer relay.close()

	probes := make(chan struct{}, maxProbes)
	for {
		var line []byte
		select {
		case <-ctx.Done():
			return
		case line = <-asked:
		}
		var q request
		if json.Unmarshal(line, &q) != nil {
			say(answer{Error: "input"})
			continue
		}
		switch {
		case q.Channel < 1 || q.Channel > 512:
			say(failure(q.ID, errInput))
		case q.Revoke:
			relay.drop(q.Channel)
			say(answer{ID: q.ID})
		case q.Probe:
			select {
			case probes <- struct{}{}:
			default:
				say(answer{ID: q.ID, Error: "busy"})
				continue
			}
			go func() {
				defer func() { <-probes }()
				limit, cancel := context.WithTimeout(ctx, replyIn)
				defer cancel()
				codec, err := check(limit, dev.open, q.Channel, q.Sub)
				if err != nil {
					say(failure(q.ID, err))
					return
				}
				say(answer{ID: q.ID, Codec: codec})
			}()
		default:
			say(answer{ID: q.ID, URL: relay.issue(q.Channel, q.Sub)})
		}
	}
}
