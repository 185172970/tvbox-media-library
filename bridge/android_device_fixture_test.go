package main

import (
	"bufio"
	"crypto/md5"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	kcp "github.com/xtaci/kcp-go/v5"
	"github.com/xtaci/smux"
)

// Started only by the isolated Android emulator job. No public upstream is used.
func TestAndroidDeviceFixture(t *testing.T) {
	if os.Getenv("DYNAMIC_DEVICE_FIXTURE") != "1" {
		t.Skip("device fixture is opt-in")
	}
	block, _ := kcp.NewNoneBlockCrypt(nil)
	listener, err := kcp.ListenWithOptions("127.0.0.1:4001", block, 10, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	fmt.Println("DEVICE_FIXTURE_READY")
	for {
		conn, err := listener.AcceptKCP()
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			defer conn.Close()
			conn.SetStreamMode(true)
			conn.SetNoDelay(1, 20, 2, 1)
			conn.SetWindowSize(1024, 1024)
			conn.SetMtu(1350)
			cfg := smux.DefaultConfig()
			cfg.Version = 2
			session, err := smux.Server(conn, cfg)
			if err != nil {
				return
			}
			defer session.Close()
			stream, err := session.AcceptStream()
			if err != nil {
				return
			}
			defer stream.Close()
			_ = stream.SetDeadline(time.Now().Add(20 * time.Second))
			req, err := http.ReadRequest(bufio.NewReader(stream))
			if err != nil {
				return
			}
			want := fmt.Sprintf("%x", md5.Sum([]byte(wireProduct+"_app_secret_"+req.Header.Get("x-timestamp"))))
			if req.Header.Get("x-app-token") != want {
				_, _ = fmt.Fprint(stream, "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
				return
			}
			if req.URL.Query().Get("channelId") == "cancel" {
				time.Sleep(3 * time.Second)
				return
			}
			body := `{"proof":"android-native","padding":"` + strings.Repeat("x", 400000) + `"}`
			_, _ = fmt.Fprintf(stream, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
			time.Sleep(200 * time.Millisecond)
		}()
	}
}
