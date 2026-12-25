package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/rtsp"

	"vionvision.tech/hikvision-helper/hik"
)

const (
	ticketLife = time.Minute
	openIn     = 40 * time.Second // the plugin's source allows 45 for the handshake
	maxTickets = 1024
	maxViewers = 256
)

// opener connects to a channel. The caller stops what it gets.
type opener func(ctx context.Context, channel int, sub bool) (hik.Source, error)

// relay serves video on a loopback port. An address works once and for a
// minute, so one read from a log opens nothing.
type relay struct {
	ctx      context.Context
	open     opener
	listener net.Listener

	mu      sync.Mutex
	tickets map[string]ticket
	viewers map[*viewer]struct{}
}

type ticket struct {
	channel int
	sub     bool
	until   time.Time
}

type viewer struct {
	channel int
	cancel  context.CancelFunc
}

func newRelay(ctx context.Context, open opener) (*relay, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	r := &relay{ctx: ctx, open: open, listener: listener, tickets: map[string]ticket{}, viewers: map[*viewer]struct{}{}}
	go r.accept()
	return r, nil
}

func (r *relay) accept() {
	for {
		conn, err := r.listener.Accept()
		if err != nil {
			return
		}
		go r.serve(conn)
	}
}

func (r *relay) close() {
	_ = r.listener.Close()
	r.drop(0)
}

func (r *relay) issue(channel int, sub bool) string {
	random := make([]byte, 24)
	_, _ = rand.Read(random) // never fails, see crypto/rand
	token := hex.EncodeToString(random)
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	oldest := ""
	for key, t := range r.tickets {
		if now.After(t.until) {
			delete(r.tickets, key)
		} else if oldest == "" || t.until.Before(r.tickets[oldest].until) {
			oldest = key
		}
	}
	if len(r.tickets) >= maxTickets {
		delete(r.tickets, oldest)
	}
	r.tickets[token] = ticket{channel, sub, now.Add(ticketLife)}
	return fmt.Sprintf("rtsp://%s/%s", r.listener.Addr(), token)
}

// take uses a ticket up and counts its bearer among the viewers.
func (r *relay) take(token string, cancel context.CancelFunc) (ticket, *viewer) {
	r.mu.Lock()
	defer r.mu.Unlock()
	t, ok := r.tickets[token]
	delete(r.tickets, token)
	if !ok || time.Now().After(t.until) || len(r.viewers) >= maxViewers {
		return t, nil
	}
	v := &viewer{t.channel, cancel}
	r.viewers[v] = struct{}{}
	return t, v
}

// drop ends the tickets and the viewers of a channel, or of all with 0.
func (r *relay) drop(channel int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for key, t := range r.tickets {
		if channel == 0 || t.channel == channel {
			delete(r.tickets, key)
		}
	}
	for v := range r.viewers {
		if channel == 0 || v.channel == channel {
			v.cancel()
		}
	}
}

func (r *relay) serve(conn net.Conn) {
	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	defer conn.Close()
	// a revoked channel, a gone plugin: the connection ends whatever it waits for
	context.AfterFunc(ctx, func() { _ = conn.Close() })

	server := rtsp.NewServer(conn)
	server.SessionName = "VION"
	var src hik.Source
	var self *viewer
	defer func() {
		if src != nil {
			_ = src.Stop()
		}
		_ = server.Stop()
		r.mu.Lock()
		delete(r.viewers, self)
		r.mu.Unlock()
	}()
	server.Listen(func(msg any) {
		if msg != rtsp.MethodDescribe || self != nil {
			return
		}
		var t ticket
		if t, self = r.take(strings.TrimPrefix(server.URL.Path, "/"), cancel); self == nil {
			return // answered with 404
		}
		limit, done := context.WithTimeout(ctx, openIn)
		defer done()
		opened, err := r.open(limit, t.channel, t.sub)
		if err != nil {
			return
		}
		src = opened
		_, codec := video(src)
		if codec == nil {
			return
		}
		attach(server, src)
	})
	// a client that connects and says nothing does not stay
	_ = conn.SetReadDeadline(time.Now().Add(openIn + 5*time.Second))
	if server.Accept() != nil || len(server.Senders) == 0 {
		return
	}
	go func() {
		defer cancel()
		_ = src.Start()
	}()
	_ = server.Handle()
}

// attach passes on the video and the first sound the device offers.
func attach(server *rtsp.Conn, src hik.Source) {
	kinds := map[string]bool{}
	for _, media := range src.GetMedias() {
		if media.Direction != core.DirectionRecvonly || kinds[media.Kind] {
			continue
		}
		for _, codec := range media.Codecs {
			if media.Kind == core.KindVideo && codec.Name != core.CodecH264 && codec.Name != core.CodecH265 {
				continue
			}
			track, err := src.GetTrack(media, codec)
			if err != nil {
				continue
			}
			if server.AddTrack(media, codec, track) == nil {
				kinds[media.Kind] = true
			}
			break
		}
	}
}
