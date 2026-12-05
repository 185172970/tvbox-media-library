package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/md5"
	"crypto/sha256"
	"fmt"
	"net"
	"net/http"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	kcp "github.com/xtaci/kcp-go/v5"
	"github.com/xtaci/smux"
)

type impairedPackets struct {
	net.PacketConn
	mu sync.Mutex
	n  int
}

func (p *impairedPackets) WriteTo(data []byte, addr net.Addr) (int, error) {
	p.mu.Lock()
	p.n++
	n := p.n
	p.mu.Unlock()
	// Lose three adjacent packets so parity alone cannot repair the gap.
	if n%29 >= 6 && n%29 <= 8 {
		return len(data), nil
	}
	if n%11 == 0 {
		copyOfData := append([]byte(nil), data...)
		time.AfterFunc(35*time.Millisecond, func() { _, _ = p.PacketConn.WriteTo(copyOfData, addr) })
		return len(data), nil
	}
	return p.PacketConn.WriteTo(data, addr)
}

func TestAndroidMetadataTransportInterop(t *testing.T) {
	java, e1 := exec.LookPath("java")
	javac, e2 := exec.LookPath("javac")
	if e1 != nil || e2 != nil {
		t.Skip("Java toolchain unavailable; Android job runs this test with JDK 21")
	}
	classes := t.TempDir()
	cmd := exec.Command(javac, "--release", "8", "-Xlint:-options", "-encoding", "UTF-8", "-d", classes,
		filepath.Join("..", "android", "app", "src", "main", "java", "io", "github", "u185172970", "medialibrary", "LiveMetadataTransport.java"),
		filepath.Join("..", "android", "tests", "TransportHarness.java"))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Java 8 compilation failed: %v: %s", err, out)
	}
	body := []byte(`{"items":"` + strings.Repeat("catalog-data-0123456789", 33000) + `"}`)
	for _, mode := range []string{"normal", "loss-and-reordering", "chunked", "gzip", "oversize", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			udp, err := net.ListenPacket("udp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer udp.Close()
			var packetConn net.PacketConn = udp
			if mode == "loss-and-reordering" {
				packetConn = &impairedPackets{PacketConn: udp}
			}
			block, _ := kcp.NewNoneBlockCrypt(nil)
			listener, err := kcp.ServeConn(block, 10, 2, packetConn)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			errors := make(chan error, 1)
			go func() {
				conn, err := listener.AcceptKCP()
				if err != nil {
					errors <- err
					return
				}
				defer conn.Close()
				conn.SetStreamMode(true)
				conn.SetNoDelay(1, 20, 2, 1)
				conn.SetWindowSize(1024, 1024)
				conn.SetMtu(1350)
				cfg := smux.DefaultConfig()
				cfg.Version = 2
				session, err := smux.Server(conn, cfg)
				if err != nil {
					errors <- err
					return
				}
				defer session.Close()
				stream, err := session.AcceptStream()
				if err != nil {
					errors <- err
					return
				}
				defer stream.Close()
				stream.SetDeadline(time.Now().Add(20 * time.Second))
				req, err := http.ReadRequest(bufio.NewReader(stream))
				if err != nil {
					errors <- err
					return
				}
				want := fmt.Sprintf("%x", md5.Sum([]byte(wireProduct+"_app_secret_"+req.Header.Get("x-timestamp"))))
				if req.URL.Path != "/m3u" || req.Header.Get("x-app-token") != want {
					errors <- fmt.Errorf("invalid Android protocol request")
					return
				}
				if mode == "cancel" {
					time.Sleep(time.Second)
					errors <- nil
					return
				}
				if mode == "oversize" {
					_, err = fmt.Fprintf(stream, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n", maxResponse+1)
				} else if mode == "chunked" {
					_, err = fmt.Fprint(stream, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
					for at := 0; at < len(body) && err == nil; at += 3000 {
						end := at + 3000
						if end > len(body) {
							end = len(body)
						}
						_, err = fmt.Fprintf(stream, "%x;fixture=1\r\n%s\r\n", end-at, body[at:end])
					}
					if err == nil {
						_, err = fmt.Fprint(stream, "0\r\n\r\n")
					}
				} else {
					payload := body
					encoding := ""
					if mode == "gzip" {
						var out bytes.Buffer
						gz := gzip.NewWriter(&out)
						_, _ = gz.Write(body)
						_ = gz.Close()
						payload = out.Bytes()
						encoding = "Content-Encoding: gzip\r\n"
					}
					_, err = fmt.Fprintf(stream, "HTTP/1.1 200 OK\r\n%sContent-Length: %d\r\n\r\n", encoding, len(payload))
					if err == nil {
						_, err = stream.Write(payload)
					}
				}
				errors <- err
				time.Sleep(150 * time.Millisecond)
			}()
			port := strconv.Itoa(udp.LocalAddr().(*net.UDPAddr).Port)
			out, err := exec.Command(java, "-cp", classes, "io.github.u185172970.medialibrary.TransportHarness", port, mode).CombinedOutput()
			if err != nil {
				t.Fatalf("Android transport failed: %v: %s", err, out)
			}
			want := fmt.Sprintf("%x", sha256.Sum256(body))
			if mode == "oversize" {
				want = "rejected"
			}
			if mode == "cancel" {
				want = "cancelled"
			}
			if string(out) != want {
				t.Fatalf("response corrupted: got %q", out)
			}
			select {
			case err := <-errors:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("server did not finish")
			}
		})
	}
}
