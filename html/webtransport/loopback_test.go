package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/quic-go/http3"
	wt "github.com/quic-go/webtransport-go"
)

//go:embed testdata/echo.ts
var echoSource string

// Exercise the native C ABI and the compiled page library over loopback UDP.
func TestLoopback(t *testing.T) {
	root, err := filepath.Abs("../../../..")
	if err != nil {
		t.Fatal(err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	sock, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer sock.Close()
	origin := "https://" + sock.LocalAddr().String()
	mux := http.NewServeMux()
	h3 := &http3.Server{Handler: mux, TLSConfig: &tls.Config{NextProtos: []string{"h3"}, Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}}
	wt.ConfigureHTTP3Server(h3)
	server := &wt.Server{H3: h3, ApplicationProtocols: []string{"echo"}}
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != origin {
			http.Error(w, "origin", 403)
			return
		}
		s, err := server.Upgrade(w, r)
		if err != nil {
			return
		}
		ctx := s.Context()
		b, err := s.ReceiveDatagram(ctx)
		if err != nil || s.SendDatagram(b) != nil {
			return
		}
		stream, err := s.AcceptStream(ctx)
		if err != nil {
			return
		}
		io.Copy(stream, stream)
		stream.Close()
		in, err := s.AcceptUniStream(ctx)
		if err != nil {
			return
		}
		out, err := s.OpenUniStreamSync(ctx)
		if err != nil {
			return
		}
		io.Copy(out, in)
		out.Close()
		remote, err := s.OpenStreamSync(ctx)
		if err != nil {
			return
		}
		if _, err = remote.Write(b); err != nil {
			return
		}
		remote.Close()
		reply, err := io.ReadAll(remote)
		if err == nil && bytes.Equal(reply, b) {
			s.CloseWithError(42, "complete")
		} else {
			s.CloseWithError(1, "echo mismatch")
		}
	})
	go server.Serve(sock)
	defer server.Close()
	dir := t.TempDir()
	src := filepath.Join(dir, "echo.ts")
	image := filepath.Join(dir, "echo.zx")
	hash, _ := json.Marshal(sha256.Sum256(der))
	source := strings.NewReplacer("SERVER_URL", origin+"/echo", "[0]", string(hash)).Replace(echoSource)
	if err := os.WriteFile(src, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	run := func(name string, args ...string) string {
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, filepath.Join(root, "build", name), args...)
		cmd.Dir = root
		cmd.Env = append(os.Environ(), "ZIRAN_HTML_ADDRESS="+origin+"/", "ZIRAN_ROOT="+root)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v\n%s", name, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	run("ziran-compile", "source", src, "-o", image)
	if got := run("ziran-run", image); got != "WebTransportError WebTransportError\necho\n10,0,255\n10,0,255\n10,0,255\n10,0,255\n42 complete" {
		t.Fatalf("unexpected session results: %s", got)
	}
}
