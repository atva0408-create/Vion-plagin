package hik

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
)

// Stream is one channel of a device in one quality.
type Stream struct {
	Serial     string
	DeviceName string
	DeviceType string
	Channel    int
	Subtype    string // "main" | "sub"
	Online     bool
}

type device struct {
	Serial string `json:"deviceSerial"`
	Name   string `json:"name"`
	Type   string `json:"deviceType"`
	Status int    `json:"status"` // 1 = online
}

type camera struct {
	Name    string `json:"cameraName"`
	Channel int    `json:"channelNo"`
	Quality []struct {
		Type int `json:"streamType"` // 1 = main, 2 = sub
	} `json:"videoQualityInfos"`
}

// Streams lists what the account can show. It only reads.
func (a *Account) Streams(ctx context.Context) ([]Stream, error) {
	var out []Stream
	err := a.signed(ctx, func(in *login) error {
		out = nil
		var devices []device
		err := a.pages(ctx, in, "CONNECTION,STATUS", func(raw json.RawMessage) (bool, error) {
			var page struct {
				Devices []device `json:"deviceInfos"`
			}
			if err := json.Unmarshal(raw, &page); err != nil {
				return false, errors.New("hik: device list is not readable")
			}
			devices = append(devices, page.Devices...)
			return false, nil
		})
		if err != nil {
			return err
		}
		var failed error
		read := 0
		for _, d := range devices {
			cameras, err := a.cameras(ctx, in, d.Serial)
			if err != nil {
				failed = err // one device without an answer does not hide the others
				continue
			}
			read++
			for _, c := range cameras {
				name := c.Name
				if name == "" {
					name = d.Name
				}
				for _, sub := range qualities(c) {
					out = append(out, Stream{d.Serial, name, d.Type, c.Channel, sub, d.Status == 1})
				}
			}
		}
		if read == 0 {
			return failed
		}
		return nil
	})
	return out, err
}

// qualities returns what a channel offers, main first. A channel that does not
// say is taken to have both.
func qualities(c camera) []string {
	var main, sub bool
	for _, q := range c.Quality {
		main = main || q.Type == 1
		sub = sub || q.Type == 2
	}
	switch {
	case main && !sub:
		return []string{"main"}
	case sub && !main:
		return []string{"sub"}
	}
	return []string{"main", "sub"}
}

func (a *Account) cameras(ctx context.Context, in *login, serial string) ([]camera, error) {
	var out struct {
		Meta    meta     `json:"meta"`
		Cameras []camera `json:"cameraInfos"`
	}
	if err := a.call(ctx, http.MethodGet, in.base+"/v3/userdevices/v1/cameras/info?deviceSerial="+url.QueryEscape(serial), in.id, nil, &out); err != nil {
		return nil, err
	}
	if out.Meta.Code != http.StatusOK {
		return nil, errRejected{out.Meta.Code}
	}
	return out.Cameras, nil
}
