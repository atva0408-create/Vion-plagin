package hik

import (
	"context"
	"errors"
	"time"

	"github.com/AlexxIT/go2rtc/pkg/core"
)

// Source sends the video and sound of one channel.
type Source interface {
	core.Producer
	GetMedias() []*core.Media
}

const (
	directIn     = 12 * time.Second // to open and show the first pictures
	indirectHold = time.Hour        // then a direct connection is tried again
)

// Open connects to a channel and returns once its video format is known. The
// device is asked for a direct connection first. Where its network does not
// allow one the vendor's relay is used, as in the Hik-Connect app.
func (a *Account) Open(ctx context.Context, serial string, channel int, sub bool) (Source, error) {
	if a.directWorth(serial) {
		limit, cancel := context.WithTimeout(ctx, directIn)
		defer cancel()
		src, err := a.openDirect(limit, serial, channel, sub)
		var no *Refusal
		if err == nil || ctx.Err() != nil || errors.As(err, &no) || errors.Is(err, ErrEncrypted) {
			return src, err
		}
		a.avoidDirect(serial)
	}
	return a.openRelayed(ctx, serial, channel, sub)
}

func (a *Account) directWorth(serial string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return time.Now().After(a.indirect[serial])
}

func (a *Account) avoidDirect(serial string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.indirect[serial] = time.Now().Add(indirectHold)
}
