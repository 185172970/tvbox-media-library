package main

import (
	"bufio"
	"context"
	"crypto/md5"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	kcp "github.com/xtaci/kcp-go/v5"
	"github.com/xtaci/smux"
)

func TestKCPCheckoutProtocol(t *testing.T) {
	t.Run("standard", func(t *testing.T) { testCheckout(t, "n88aa83", "/checkout?channelId=n88aa83") })
	t.Run("platform", func(t *testing.T) { testCheckout(t, "/douyu/1226741", "/checkout?channelId=%2Fdouyu%2F1226741") })
}

func testCheckout(t *testing.T, id, expected string) {
	t.Helper()
	block, _ := kcp.NewNoneBlockCrypt(nil)
	listener, err := kcp.ListenWithOptions("127.0.0.1:0", block, 10, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	serverErr := make(chan error, 1)
	go func() {
		conn, err := listener.AcceptKCP()
		if err != nil {
			serverErr <- err
			return
		}
		defer conn.Close()
		conn.SetStreamMode(true)
		cfg := smux.DefaultConfig()
		cfg.Version = 2
		session, err := smux.Server(conn, cfg)
		if err != nil {
			serverErr <- err
			return
		}
		defer session.Close()
		stream, err := session.AcceptStream()
		if err != nil {
			serverErr <- err
			return
		}
		defer stream.Close()
		stream.SetDeadline(time.Now().Add(3 * time.Second))
		req, err := http.ReadRequest(bufio.NewReader(stream))
		if err != nil {
			serverErr <- err
			return
		}
		if req.URL.String() != expected || req.Host != "127.0.0.1:48881" {
			serverErr <- fmt.Errorf("unexpected checkout path/host")
			return
		}
		want := fmt.Sprintf("%x", md5.Sum([]byte(wireProduct+"_app_secret_"+req.Header.Get("x-timestamp"))))
		if req.Header.Get("x-app-token") != want || req.Header.Get("x-app-version") != appVersion {
			serverErr <- fmt.Errorf("missing protocol headers")
			return
		}
		body := `{"success":true,"streamUrl":"https://media.example/live.m3u8"}`
		_, err = fmt.Fprintf(stream, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
		serverErr <- err
		// Keep the session alive until the client has consumed buffered data.
		time.Sleep(100 * time.Millisecond)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	data, err := fetch(ctx, listener.Addr().String(), request{Operation: "resolve", ChannelID: id, UserID: "00000000-0000-4000-8000-000000000000"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"success":true`) {
		t.Fatal("checkout JSON was lost")
	}
	if err := <-serverErr; err != nil {
		t.Fatal(err)
	}
}

func TestRejectsArbitraryRoutes(t *testing.T) {
	for _, id := range []string{"", "../m3u", "x&channelId=y", "x\r\nHeader: injected"} {
		_, err := (request{Operation: "resolve", ChannelID: id, UserID: "00000000-0000-4000-8000-000000000000"}).path()
		if err == nil {
			t.Fatalf("accepted invalid channel ID %q", id)
		}
	}
}
