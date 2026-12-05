// live-bridge only exchanges channel metadata and checkout JSON. Media continues
// through the desktop's existing HTTP proxy; this process opens no local port.
package main

import (
	"bufio"
	"context"
	"crypto/md5"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"time"

	kcp "github.com/xtaci/kcp-go/v5"
	"github.com/xtaci/smux"
)

const upstream = "kcp3.openz.xyz:4000"
const appVersion = "1.3.2"
const maxResponse = 4 << 20

var wireProduct = protocolProduct()

func protocolProduct() string {
	value := []byte{41, 59, 51, 54, 63, 51, 46, 44}
	for i := range value {
		value[i] ^= 0x5a
	}
	return string(value)
}

var channelPattern = regexp.MustCompile(`^(?:[a-zA-Z0-9_-]{1,128}|/(?:douyu|yy|huya)/[a-zA-Z0-9_-]{1,64})$`)
var userPattern = regexp.MustCompile(`^[a-fA-F0-9-]{36}$`)

type request struct {
	Operation string `json:"operation"`
	ChannelID string `json:"channelId,omitempty"`
	UserID    string `json:"userId"`
}

type reply struct {
	Data  json.RawMessage `json:"data,omitempty"`
	Error string          `json:"error,omitempty"`
}

func (r request) path() (string, error) {
	if !userPattern.MatchString(r.UserID) {
		return "", errors.New("无效的直播客户端标识")
	}
	switch r.Operation {
	case "catalog":
		return "/m3u", nil
	case "resolve":
		if channelPattern.MatchString(r.ChannelID) {
			return "/checkout?channelId=" + url.QueryEscape(r.ChannelID), nil
		}
	}
	return "", errors.New("无效的直播取流请求")
}

func fetch(ctx context.Context, address string, input request) (json.RawMessage, error) {
	path, err := input.path()
	if err != nil {
		return nil, err
	}
	// The service uses KCP's unencrypted block framing and SMUX v2. Do not
	// replace the framing with a nil cipher: that changes the wire protocol.
	block, _ := kcp.NewNoneBlockCrypt(nil)
	conn, err := kcp.DialWithOptions(address, block, 10, 2)
	if err != nil {
		return nil, errors.New("无法连接直播目录服务")
	}
	defer conn.Close()
	conn.SetStreamMode(true)
	conn.SetWriteDelay(false)
	conn.SetNoDelay(0, 30, 2, 1)
	conn.SetWindowSize(1024, 1024)
	conn.SetMtu(1350)
	cfg := smux.DefaultConfig()
	cfg.Version = 2
	cfg.KeepAliveInterval = 10 * time.Second
	session, err := smux.Client(conn, cfg)
	if err != nil {
		return nil, errors.New("无法建立直播取流会话")
	}
	defer session.Close()
	stream, err := session.OpenStream()
	if err != nil {
		return nil, errors.New("直播取流会话已断开")
	}
	defer stream.Close()
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(18 * time.Second)
	}
	stream.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { _ = stream.Close() })
	defer stop()

	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:48881"+path, nil)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	req.Header.Set("User-Agent", "com."+wireProduct+"/"+appVersion+" (1)")
	req.Header.Set("x-app-version", appVersion)
	req.Header.Set("x-user-id", input.UserID)
	req.Header.Set("x-timestamp", ts)
	// Application protocol identifier, generated per request. No captured
	// device token, user identity or temporary signed stream is bundled.
	token := md5.Sum([]byte(wireProduct + "_app_secret_" + ts))
	req.Header.Set("x-app-token", fmt.Sprintf("%x", token))
	req.Header.Set("Content-Type", "application/json")
	if err = req.Write(stream); err != nil {
		return nil, errors.New("发送直播取流请求失败")
	}
	res, err := http.ReadResponse(bufio.NewReader(stream), req)
	if err != nil {
		return nil, errors.New("直播取流服务超时或连接中断")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("直播取流服务返回 HTTP %d", res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, maxResponse+1))
	if err != nil || len(data) > maxResponse || !json.Valid(data) {
		return nil, errors.New("直播取流服务返回内容无效")
	}
	return json.RawMessage(data), nil
}

func main() {
	var input request
	var result reply
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 4096)).Decode(&input); err != nil {
		result.Error = "无效的直播取流参数"
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
		defer cancel()
		data, err := fetch(ctx, upstream, input)
		if err != nil {
			result.Error = err.Error()
		} else {
			result.Data = data
		}
	}
	_ = json.NewEncoder(os.Stdout).Encode(result)
}
