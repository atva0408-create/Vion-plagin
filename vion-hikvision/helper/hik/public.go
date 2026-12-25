package hik

import (
	"context"
	"errors"
	"net/netip"
	"syscall"
)

func publicOnly(_ context.Context, _, address string, _ syscall.RawConn) error {
	at, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if ip := at.Addr(); !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return errors.New("hik: the relay address is not public")
	}
	return nil
}
