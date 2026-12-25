package hik

// Account API of Hik-Connect: sign-in, the list of devices and what a direct
// P2P session needs. Every country group has a server of its own and knows
// only the accounts registered there; see countries.ts of the plugin.

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultServer serves connections saved before the country was asked for.
	DefaultServer = "api.hik-connect.com"

	channelType = "55"       // identifies the client to the API
	featureCode = "deadbeef" // per-install fingerprint; a fixed value is accepted

	apiTimeout  = 15 * time.Second
	maxResponse = 8 << 20
	pageSize    = 50
	maxPages    = 40

	// A refused account is not tried again at once: live view asks for a new
	// connection every few seconds and would get the account locked.
	refusalHold = 5 * time.Minute
)

// Refusal is a sign-in the service answered with a no.
type Refusal struct {
	Reason string // "auth", "captcha" or "terminal"
	Code   int    // the service's own number, for the log
}

func (r *Refusal) Error() string { return fmt.Sprintf("hik: sign-in refused: %s %d", r.Reason, r.Code) }

// errRejected is an answer of the API to a signed-in request other than "ok".
type errRejected struct{ code int }

func (e errRejected) Error() string { return fmt.Sprintf("hik: api code %d", e.code) }

var ownServer = regexp.MustCompile(`^[a-z0-9-]{1,40}\.hik-connect(ru)?\.com$`)

// ValidServer tells whether credentials may be sent to a host: the vendor's
// two Hik-Connect domains and nothing else, whoever names it.
func ValidServer(host string) bool { return ownServer.MatchString(host) }

type apiServer struct {
	IP   string `json:"ip"`
	Port int    `json:"port"`
}

type p2pConfig struct {
	servers    []apiServer
	secretKey  string // its first 32 characters are the link key
	keyVersion int
	// the device's address as the service sees it
	wanIP         string
	netIP         string
	netStreamPort int
}

type p2pSecret struct {
	key       []byte // 32 bytes
	saltIndex byte
	saltVer   byte
	servers   []apiServer
}

type login struct {
	id   string // a JWT
	base string
}

// Account signs in once and shares the session between the channels.
type Account struct {
	base     string
	user     string
	password string
	http     *http.Client

	mu        sync.Mutex
	current   *login
	refused   *Refusal
	refusedAt time.Time
	indirect  map[string]time.Time // devices without a direct connection, until when
}

func NewAccount(server, user, password string) *Account {
	if server == "" {
		server = DefaultServer
	}
	return &Account{
		base:     "https://" + server,
		user:     user,
		password: password,
		indirect: map[string]time.Time{},
		http: &http.Client{
			Timeout: apiTimeout,
			// a redirect would repeat the credentials somewhere else
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

type meta struct {
	Code int `json:"code"`
}

func (a *Account) call(ctx context.Context, method, address, session string, form url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, address, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("clientType", channelType)
	req.Header.Set("featureCode", featureCode)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if session != "" {
		req.Header.Set("sessionId", session)
	}
	res, err := a.http.Do(req)
	if err != nil {
		// url.Error quotes the address; nothing of it belongs in a message
		var wrapped *url.Error
		if errors.As(err, &wrapped) {
			err = wrapped.Err
		}
		return fmt.Errorf("hik: request: %w", err)
	}
	defer res.Body.Close()
	if err = json.NewDecoder(io.LimitReader(res.Body, maxResponse)).Decode(out); err != nil {
		return fmt.Errorf("hik: answer of status %d is not readable", res.StatusCode)
	}
	return nil
}

// refusal sorts the numbers of the sign-in answer. An unknown one is told as a
// refused account together with its number; the service's own trouble is not.
func refusal(code int) error {
	switch {
	case code == 1015 || code == 1011 || code == 1101:
		return &Refusal{"captcha", code}
	case code == 6002:
		return &Refusal{"terminal", code}
	case code >= 1000:
		return &Refusal{"auth", code}
	}
	return errRejected{code}
}

const otherRegion = 1100

func (a *Account) signIn(ctx context.Context) (*login, error) {
	digest := md5.Sum([]byte(a.password))
	form := url.Values{
		"account":     {a.user},
		"password":    {hex.EncodeToString(digest[:])},
		"featureCode": {featureCode},
	}
	base := a.base
	for moved := false; ; moved = true {
		var out struct {
			Meta    meta `json:"meta"`
			Session struct {
				ID string `json:"sessionId"`
			} `json:"loginSession"`
			Area struct {
				Domain string `json:"apiDomain"`
			} `json:"loginArea"`
		}
		if err := a.call(ctx, http.MethodPost, base+"/v3/users/login/v2", "", form, &out); err != nil {
			return nil, err
		}
		next := ""
		if ValidServer(out.Area.Domain) {
			next = "https://" + out.Area.Domain
		}
		switch {
		case out.Meta.Code == otherRegion && next != "" && !moved:
			base = next
			continue
		case out.Meta.Code != http.StatusOK:
			return nil, refusal(out.Meta.Code)
		case out.Session.ID == "":
			return nil, errors.New("hik: sign-in returned no session")
		}
		if next == "" {
			next = base
		}
		return &login{id: out.Session.ID, base: next}, nil
	}
}

// session returns the current sign-in or makes one. Channels opened together
// wait for the same one.
func (a *Account) session(ctx context.Context) (*login, bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.current != nil {
		return a.current, false, nil
	}
	if a.refused != nil && time.Since(a.refusedAt) < refusalHold {
		return nil, false, a.refused
	}
	in, err := a.signIn(ctx)
	if err != nil {
		var no *Refusal
		if errors.As(err, &no) {
			a.refused, a.refusedAt = no, time.Now()
		}
		return nil, false, err
	}
	a.current, a.refused = in, nil
	return in, true, nil
}

func (a *Account) forget(in *login) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.current == in {
		a.current = nil
	}
}

// signed runs work with a session. An older session the service no longer
// accepts is replaced once.
func (a *Account) signed(ctx context.Context, work func(*login) error) error {
	for again := false; ; again = true {
		in, fresh, err := a.session(ctx)
		if err != nil {
			return err
		}
		err = work(in)
		var no errRejected
		if !errors.As(err, &no) || fresh || again {
			return err
		}
		a.forget(in)
	}
}

// pages walks the list of devices until see returns true.
func (a *Account) pages(ctx context.Context, in *login, filter string, see func(raw json.RawMessage) (bool, error)) error {
	for page := range maxPages {
		var raw json.RawMessage
		address := fmt.Sprintf("%s/v3/userdevices/v1/resources/pagelist?groupId=-1&limit=%d&offset=%d&filter=%s", in.base, pageSize, page*pageSize, filter)
		if err := a.call(ctx, http.MethodGet, address, in.id, nil, &raw); err != nil {
			return err
		}
		var head struct {
			Meta    meta              `json:"meta"`
			Devices []json.RawMessage `json:"deviceInfos"`
		}
		if err := json.Unmarshal(raw, &head); err != nil {
			return errors.New("hik: device list is not readable")
		}
		if head.Meta.Code != http.StatusOK {
			return errRejected{head.Meta.Code}
		}
		done, err := see(raw)
		if err != nil || done || len(head.Devices) < pageSize {
			return err
		}
	}
	return nil
}

var errNoP2P = errors.New("hik: the service has no P2P entry for the device")

// ErrEncrypted tells that the device encrypts its pictures for Hik-Connect. They
// would arrive and stay unreadable.
var ErrEncrypted = errors.New("hik: the device encrypts its video")

func (a *Account) p2pConfig(ctx context.Context, in *login, serial string) (*p2pConfig, error) {
	var found *p2pConfig
	err := a.pages(ctx, in, "P2P,KMS,CONNECTION,STATUS", func(raw json.RawMessage) (bool, error) {
		var out struct {
			P2P map[string][]apiServer `json:"P2P"`
			KMS map[string]struct {
				SecretKey string `json:"secretKey"`
				Version   string `json:"version"`
			} `json:"KMS"`
			Connection map[string]struct {
				NetIP string `json:"netIp"`
				WanIP string `json:"wanIp"`
				Port  int    `json:"netStreamPort"`
			} `json:"CONNECTION"`
			Status map[string]struct {
				Encrypted int `json:"isEncrypt"`
			} `json:"STATUS"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			return false, errors.New("hik: P2P entry is not readable")
		}
		if out.Status[serial].Encrypted == 1 {
			return true, ErrEncrypted
		}
		servers, ok := out.P2P[serial]
		if !ok {
			return false, nil
		}
		kms, conn := out.KMS[serial], out.Connection[serial]
		version, err := strconv.Atoi(kms.Version)
		if err != nil || len(kms.SecretKey) < 32 || (conn.WanIP == "" && conn.NetIP == "") {
			return false, errNoP2P
		}
		found = &p2pConfig{servers: servers, secretKey: kms.SecretKey, keyVersion: version, wanIP: conn.WanIP, netIP: conn.NetIP, netStreamPort: conn.Port}
		return true, nil
	})
	if err == nil && found == nil {
		err = errNoP2P
	}
	return found, err
}

// p2pSecret fetches the rotating key of the P2P servers. A fresh one comes with
// every call, so it is asked for per connection.
func (a *Account) p2pSecret(ctx context.Context, in *login) (*p2pSecret, error) {
	var out struct {
		Servers []apiServer `json:"serverInfos"`
		Code    string      `json:"resultCode"`
		Secret  struct {
			Version   int    `json:"version"`
			SaltIndex int    `json:"saltIndex"`
			Data      string `json:"data"`
		} `json:"secret"`
	}
	if err := a.call(ctx, http.MethodPost, in.base+"/api/p2p/configurations", in.id, nil, &out); err != nil {
		return nil, err
	}
	if out.Code != "0" {
		code, _ := strconv.Atoi(out.Code)
		return nil, errRejected{code}
	}
	key, err := parseByteArray(out.Secret.Data)
	if err != nil || len(key) != 32 {
		return nil, errors.New("hik: P2P key is not readable")
	}
	return &p2pSecret{key: key, saltIndex: byte(out.Secret.SaltIndex), saltVer: byte(out.Secret.Version), servers: out.Servers}, nil
}

// parseByteArray reads "[b0, b1, ...]" with signed decimal bytes.
func parseByteArray(s string) ([]byte, error) {
	var out []byte
	for part := range strings.SplitSeq(strings.Trim(strings.TrimSpace(s), "[]"), ",") {
		v, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil {
			return nil, err
		}
		out = append(out, byte(v))
	}
	return out, nil
}

// userID returns the account's id, the "aud" claim of the session.
func userID(session string) string {
	parts := strings.Split(session, ".")
	if len(parts) != 3 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims struct {
		Aud string `json:"aud"`
	}
	_ = json.Unmarshal(payload, &claims)
	return claims.Aud
}
