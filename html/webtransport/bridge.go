// C ABI for webtransport-go. Only the host owns sockets and QUIC state.
package main

/*
#include <stdint.h>
#include <stdlib.h>
*/
import "C"
import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"runtime/cgo"
	"sync"
	"time"
	"unsafe"

	wt "github.com/quic-go/webtransport-go"
)

type options struct {
	URL       string
	Protocols []string
	Hashes    [][]byte
}

type event struct {
	kind     string
	id, code int64
	text     string
	data     []byte
}

type reader interface {
	io.Reader
	CancelRead(wt.StreamErrorCode)
}

type writer interface {
	io.WriteCloser
	CancelWrite(wt.StreamErrorCode)
}

type client struct {
	ctx           context.Context
	cancel        context.CancelFunc
	events        chan event
	session       *wt.Session
	reads, writes sync.Map
}

func (c *client) emit(e event) {
	select {
	case c.events <- e:
	case <-c.ctx.Done():
	}
}

func (c *client) accept(bidi bool) error {
	for {
		if bidi {
			s, err := c.session.AcceptStream(c.ctx)
			if err != nil {
				return err
			}
			id := int64(s.StreamID())
			c.reads.Store(id, s)
			c.writes.Store(id, s)
			c.emit(event{kind: "incoming-bidi", id: id})
		} else {
			s, err := c.session.AcceptUniStream(c.ctx)
			if err != nil {
				return err
			}
			id := int64(s.StreamID())
			c.reads.Store(id, s)
			c.emit(event{kind: "incoming-uni", id: id})
		}
	}
}

func (c *client) datagrams() {
	for {
		b, err := c.session.ReceiveDatagram(c.ctx)
		if err != nil {
			return
		}
		c.emit(event{kind: "datagram", data: b})
	}
}

func (c *client) dial(o options, origin string) {
	d := wt.Transport{ApplicationProtocols: o.Protocols}
	defer d.Close()
	if len(o.Hashes) > 0 {
		// Certificate hashes replace CA authentication only for short-lived, currently valid leaves.
		d.TLSClientConfig = &tls.Config{InsecureSkipVerify: true, VerifyConnection: func(s tls.ConnectionState) error {
			if len(s.PeerCertificates) > 0 {
				leaf := s.PeerCertificates[0]
				now := time.Now()
				if leaf.PublicKeyAlgorithm != x509.RSA && leaf.NotAfter.Sub(leaf.NotBefore) <= 14*24*time.Hour && !now.Before(leaf.NotBefore) && now.Before(leaf.NotAfter) {
					digest := sha256.Sum256(leaf.Raw)
					for _, h := range o.Hashes {
						if len(h) == sha256.Size && digest == [sha256.Size]byte(h) {
							return nil
						}
					}
				}
			}
			return errors.New("WebTransport certificate hash or validity mismatch")
		}}
	}
	ctx, cancel := context.WithTimeout(c.ctx, 15*time.Second)
	defer cancel()
	_, s, err := d.Dial(ctx, o.URL, http.Header{"Origin": {origin}})
	if err != nil {
		c.emit(event{kind: "failed", text: err.Error()})
		return
	}
	c.session = s
	c.emit(event{kind: "ready", text: s.SessionState().ApplicationProtocol})
	// Session.Context signals termination but does not retain the close capsule.
	// AcceptStream returns the peer's actual session error, including code and reason.
	ended := make(chan error, 1)
	go func() { ended <- c.accept(true) }()
	go c.accept(false)
	go c.datagrams()
	select {
	case <-c.ctx.Done():
		s.CloseWithError(0, "")
	case err := <-ended:
		var se *wt.SessionError
		if errors.As(err, &se) && se.Remote {
			c.emit(event{kind: "closed", code: int64(se.ErrorCode), text: se.Message})
		} else {
			c.emit(event{kind: "failed", text: err.Error()})
		}
	}
}

//export wt_start
func wt_start(config, origin *C.char) C.uintptr_t {
	var o options
	if json.Unmarshal([]byte(C.GoString(config)), &o) != nil {
		return 0
	}
	u, err := url.Parse(o.URL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return 0
	}
	ctx, cancel := context.WithCancel(context.Background())
	c := &client{ctx: ctx, cancel: cancel, events: make(chan event, 64)}
	go c.dial(o, C.GoString(origin))
	return C.uintptr_t(cgo.NewHandle(c))
}

//export wt_poll
func wt_poll(handle C.uintptr_t, bytes *unsafe.Pointer, size *C.size_t) *C.char {
	c := cgo.Handle(handle).Value().(*client)
	select {
	case e := <-c.events:
		*size = C.size_t(len(e.data))
		if len(e.data) > 0 {
			*bytes = C.CBytes(e.data)
		}
		meta, _ := json.Marshal([]any{e.kind, e.id, e.code, e.text})
		return C.CString(string(meta))
	default:
		return nil
	}
}

func (c *client) open(id int64, bidi bool) {
	if bidi {
		s, err := c.session.OpenStreamSync(c.ctx)
		if err == nil {
			n := int64(s.StreamID())
			c.reads.Store(n, s)
			c.writes.Store(n, s)
			c.emit(event{kind: "bidi", id: id, code: n})
			return
		}
	} else {
		s, err := c.session.OpenUniStreamSync(c.ctx)
		if err == nil {
			n := int64(s.StreamID())
			c.writes.Store(n, s)
			c.emit(event{kind: "uni", id: id, code: n})
			return
		}
	}
	c.emit(event{kind: "open-error", id: id})
}

func (c *client) transfer(op string, id int64, data []byte) {
	var err error
	if op == "read" {
		v, ok := c.reads.Load(id)
		if !ok {
			return
		}
		buf := make([]byte, 16384)
		var n int
		n, err = v.(reader).Read(buf)
		if n > 0 {
			c.emit(event{kind: "bytes", id: id, data: buf[:n]})
		}
		if err == nil {
			return
		}
		c.reads.Delete(id)
		if errors.Is(err, io.EOF) {
			c.emit(event{kind: "fin", id: id})
			return
		}
	} else {
		if op == "send" {
			err = c.session.SendDatagram(data)
		} else {
			v, ok := c.writes.Load(id)
			if !ok {
				return
			}
			w := v.(writer)
			if op == "finish" {
				err = w.Close()
				c.writes.Delete(id)
			} else {
				_, err = w.Write(data)
			}
		}
		if err == nil {
			c.emit(event{kind: "sent", id: id})
			return
		}
	}
	var se *wt.StreamError
	code := int64(-1)
	if errors.As(err, &se) {
		code = int64(se.ErrorCode)
	}
	c.emit(event{kind: op + "-error", id: id, code: code, text: err.Error()})
}

//export wt_command
func wt_command(handle C.uintptr_t, name *C.char, number C.int64_t, code C.uint32_t, data unsafe.Pointer, size C.int) {
	h := cgo.Handle(handle)
	c := h.Value().(*client)
	id := int64(number)
	op := C.GoString(name)
	switch op {
	case "dispose":
		h.Delete()
		c.cancel()
	case "close":
		h.Delete()
		reason := C.GoStringN((*C.char)(data), size)
		go func() { defer c.cancel(); c.session.CloseWithError(wt.SessionErrorCode(code), reason) }()
	case "bidi", "uni":
		go c.open(id, op == "bidi")
	case "cancel":
		if r, ok := c.reads.LoadAndDelete(id); ok {
			r.(reader).CancelRead(wt.StreamErrorCode(code))
		}
	case "abort":
		if w, ok := c.writes.LoadAndDelete(id); ok {
			w.(writer).CancelWrite(wt.StreamErrorCode(code))
		}
	case "read", "write", "send", "finish":
		go c.transfer(op, id, C.GoBytes(data, size))
	}
}

func main() {}
