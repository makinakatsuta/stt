//go:build !js

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// 部屋管理（役割の割り当て・観戦者・メッセージ転送・再接続）を、
// 実際のWebSocket接続を通して確認するテストです。

var roomSeq atomic.Int64

func uniqueRoom(t *testing.T) string {
	return fmt.Sprintf("test-%s-%d", t.Name(), roomSeq.Add(1))
}

// testClient は受信をバックグラウンドで続け、届いたメッセージをチャネルに流します。
// gorilla/websocket は読み込みタイムアウト後に接続が使えなくなるため、
// 読み込みにはタイムアウトを設定せず、待ち時間はチャネル側で扱います。
type testClient struct {
	t    *testing.T
	conn *websocket.Conn
	msgs chan Message
}

func startTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(serveWs))
	t.Cleanup(srv.Close)
	return srv
}

func dialRoom(t *testing.T, srv *httptest.Server, room, id string) *testClient {
	t.Helper()
	u := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?room=" + room + "&id=" + id
	conn, _, err := websocket.DefaultDialer.Dial(u, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", u, err)
	}
	c := &testClient{t: t, conn: conn, msgs: make(chan Message, 64)}
	t.Cleanup(func() { conn.Close() })
	go func() {
		defer close(c.msgs)
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			// 改行でまとめて送られたメッセージも1件ずつ流す
			for _, line := range strings.Split(string(data), "\n") {
				var m Message
				if err := json.Unmarshal([]byte(line), &m); err != nil {
					m = Message{Type: "invalid-json:" + line}
				}
				c.msgs <- m
			}
		}
	}()
	return c
}

// next は次のメッセージを返します。時間内に届かないか、接続が閉じた場合は false です。
func (c *testClient) next(timeout time.Duration) (Message, bool) {
	select {
	case m, ok := <-c.msgs:
		return m, ok
	case <-time.After(timeout):
		return Message{}, false
	}
}

// expect は指定した種類のメッセージが次に届くことを確認します。
func (c *testClient) expect(msgType string) Message {
	c.t.Helper()
	m, ok := c.next(2 * time.Second)
	if !ok {
		c.t.Fatalf("expected %q, but no message arrived", msgType)
	}
	if m.Type != msgType {
		c.t.Fatalf("expected %q, got %q (payload %s)", msgType, m.Type, m.Payload)
	}
	return m
}

// expectNothing は短い時間、何も届かないことを確認します。
func (c *testClient) expectNothing() {
	c.t.Helper()
	if m, ok := c.next(300 * time.Millisecond); ok {
		c.t.Fatalf("expected no message, got %q (payload %s)", m.Type, m.Payload)
	}
}

func (c *testClient) send(msgType, sender string, payload any) {
	c.t.Helper()
	raw, _ := json.Marshal(payload)
	data, _ := json.Marshal(Message{Type: msgType, Sender: sender, Payload: raw})
	if err := c.conn.WriteMessage(websocket.TextMessage, data); err != nil {
		c.t.Fatalf("write: %v", err)
	}
}

type initPayload struct {
	Role   int    `json:"role"`
	RoomID string `json:"roomId"`
	ID     string `json:"id"`
}

func (c *testClient) expectInit(role int) initPayload {
	c.t.Helper()
	var p initPayload
	if err := json.Unmarshal(c.expect("init").Payload, &p); err != nil {
		c.t.Fatal(err)
	}
	if p.Role != role {
		c.t.Fatalf("expected role %d, got %d", role, p.Role)
	}
	return p
}

// joinPair は2人の選手を部屋に入れ、試合開始の通知まで受け取ります。
func joinPair(t *testing.T, srv *httptest.Server, room string) (a, b *testClient, aInit, bInit initPayload) {
	t.Helper()
	a = dialRoom(t, srv, room, "p-a")
	aInit = a.expectInit(1)
	b = dialRoom(t, srv, room, "p-b")
	bInit = b.expectInit(2)
	a.expect("opponent_joined")
	b.expect("opponent_joined")
	return
}

func setReconnectGrace(t *testing.T, d time.Duration) {
	t.Helper()
	old := reconnectGrace
	reconnectGrace = d
	t.Cleanup(func() { reconnectGrace = old })
}

func TestTwoPlayersGetRolesAndServerAssignedIDs(t *testing.T) {
	srv := startTestServer(t)
	room := uniqueRoom(t)
	_, _, aInit, bInit := joinPair(t, srv, room)

	for _, p := range []initPayload{aInit, bInit} {
		if !strings.HasPrefix(p.ID, "sv-") {
			t.Errorf("client-supplied ID should be replaced by a server ID, got %q", p.ID)
		}
		if p.RoomID != room {
			t.Errorf("roomId = %q, want %q", p.RoomID, room)
		}
	}
	if aInit.ID == bInit.ID {
		t.Errorf("players share the same ID %q", aInit.ID)
	}
}

func TestActionIsRelayedWithServerSideSender(t *testing.T) {
	srv := startTestServer(t)
	a, b, aInit, _ := joinPair(t, srv, uniqueRoom(t))

	a.send("action", "spoofed-sender", map[string]any{"actionType": "paddle", "x": 0.5})
	got := b.expect("action")
	if got.Sender != aInit.ID {
		t.Errorf("sender = %q, want server-assigned %q", got.Sender, aInit.ID)
	}
	a.expectNothing() // 送信者本人には返さない
}

func TestServerOnlyMessageTypesAreNotRelayed(t *testing.T) {
	srv := startTestServer(t)
	a, b, _, _ := joinPair(t, srv, uniqueRoom(t))

	for _, typ := range []string{"error", "init", "opponent_left", "opponent_joined", "pong"} {
		a.send(typ, "", map[string]string{"message": "<img src=x onerror=alert(1)>"})
	}
	// 許可されている action を最後に送り、それが最初に届くことで、前の5件が破棄されたとわかる。
	a.send("action", "", map[string]string{"actionType": "marker"})
	b.expect("action")
}

func TestPingIsAnsweredOnlyToSender(t *testing.T) {
	srv := startTestServer(t)
	a, b, aInit, _ := joinPair(t, srv, uniqueRoom(t))

	a.send("ping", aInit.ID, map[string]string{"sendTime": "123"})
	pong := a.expect("pong")
	if string(pong.Payload) != `{"sendTime":"123"}` {
		t.Errorf("pong payload = %s", pong.Payload)
	}
	b.expectNothing()
}

func TestThirdClientJoinsAsObserverAndCannotSend(t *testing.T) {
	srv := startTestServer(t)
	room := uniqueRoom(t)
	a, b, _, _ := joinPair(t, srv, room)

	obs := dialRoom(t, srv, room, "p-obs")
	obs.expectInit(3)

	// 観戦者の送信は選手に届かない
	obs.send("action", "", map[string]string{"actionType": "paddle"})
	a.expectNothing()
	b.expectNothing()

	// 選手の送信は観戦者にも届く
	a.send("action", "", map[string]string{"actionType": "paddle"})
	b.expect("action")
	obs.expect("action")
}

func TestObserverLimitIsFive(t *testing.T) {
	srv := startTestServer(t)
	room := uniqueRoom(t)
	joinPair(t, srv, room)

	for i := 0; i < 5; i++ {
		dialRoom(t, srv, room, fmt.Sprintf("p-obs%d", i)).expectInit(3)
	}
	extra := dialRoom(t, srv, room, "p-obs-extra")
	var p struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(extra.expect("error").Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p.Message != "Observer slots full" {
		t.Errorf("error message = %q", p.Message)
	}
}

func TestPlayerCanReconnectWithinGrace(t *testing.T) {
	setReconnectGrace(t, 2*time.Second)
	srv := startTestServer(t)
	room := uniqueRoom(t)
	a, b, aInit, _ := joinPair(t, srv, room)

	a.conn.Close()
	b.expect("opponent_disconnected")

	again := dialRoom(t, srv, room, aInit.ID)
	if p := again.expectInit(1); p.ID != aInit.ID {
		t.Errorf("reconnected ID = %q, want %q", p.ID, aInit.ID)
	}
	b.expect("opponent_reconnected")

	// 再接続後も対戦相手とやり取りできる
	again.send("action", "", map[string]string{"actionType": "paddle"})
	b.expect("action")
	// 猶予時間を過ぎても退出扱いにならない
	time.Sleep(2500 * time.Millisecond)
	b.expectNothing()
}

func TestOpponentLeftAfterGraceExpires(t *testing.T) {
	setReconnectGrace(t, 200*time.Millisecond)
	srv := startTestServer(t)
	a, b, _, _ := joinPair(t, srv, uniqueRoom(t))

	a.conn.Close()
	disc := b.expect("opponent_disconnected")
	var p struct {
		Countdown int `json:"countdown"`
	}
	if err := json.Unmarshal(disc.Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p.Countdown != 1 {
		t.Errorf("countdown = %d, want 1 (200ms rounded up)", p.Countdown)
	}
	b.expect("opponent_left")
}

func TestSlotIsReservedWhileWaitingForReconnect(t *testing.T) {
	setReconnectGrace(t, 2*time.Second)
	srv := startTestServer(t)
	room := uniqueRoom(t)
	a, b, aInit, _ := joinPair(t, srv, room)

	a.conn.Close()
	b.expect("opponent_disconnected")

	// 再接続待ちの間に来た人は、選手の枠を取らず観戦者になる
	newcomer := dialRoom(t, srv, room, "p-newcomer")
	newcomer.expectInit(3)
	b.expectNothing() // 新しい対戦は始まらない

	// 元の選手は元の役割で戻れる
	again := dialRoom(t, srv, room, aInit.ID)
	again.expectInit(1)
	b.expect("opponent_reconnected")
	newcomer.expect("opponent_reconnected")
}

func TestReconnectCountdownSecondsRoundsUp(t *testing.T) {
	cases := map[time.Duration]int{5 * time.Second: 5, 200 * time.Millisecond: 1, 1500 * time.Millisecond: 2}
	for d, want := range cases {
		setReconnectGrace(t, d)
		if got := reconnectCountdownSeconds(); got != want {
			t.Errorf("reconnectCountdownSeconds(%v) = %d, want %d", d, got, want)
		}
	}
}
