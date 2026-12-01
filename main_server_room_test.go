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

// expectRoomFull は満員のエラーが届き、その後に接続が閉じられることを確認します。
func (c *testClient) expectRoomFull() {
	c.t.Helper()
	var p struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(c.expect("error").Payload, &p); err != nil {
		c.t.Fatal(err)
	}
	if p.Message != "Room is full" {
		c.t.Errorf("error message = %q, want %q", p.Message, "Room is full")
	}
	if m, ok := c.next(2 * time.Second); ok {
		c.t.Fatalf("connection should be closed after room full, got %q", m.Type)
	}
}

// 観戦者モードは廃止した。3人目は満員として断り、選手には何も届かない。
func TestThirdClientIsRejectedAsRoomFull(t *testing.T) {
	srv := startTestServer(t)
	room := uniqueRoom(t)
	a, b, _, _ := joinPair(t, srv, room)

	dialRoom(t, srv, room, "p-third").expectRoomFull()
	a.expectNothing()
	b.expectNothing()

	// 選手同士のやり取りは続けられる
	a.send("action", "", map[string]string{"actionType": "paddle"})
	b.expect("action")
}

// init で再接続を待つ秒数を知らせる（クライアントはこの時間だけ再接続を試みる）。
func TestInitTellsReconnectSeconds(t *testing.T) {
	setReconnectGrace(t, 15*time.Second)
	srv := startTestServer(t)
	c := dialRoom(t, srv, uniqueRoom(t), "p-a")
	var p struct {
		ReconnectSeconds int `json:"reconnectSeconds"`
	}
	if err := json.Unmarshal(c.expect("init").Payload, &p); err != nil {
		t.Fatal(err)
	}
	if p.ReconnectSeconds != 15 {
		t.Errorf("reconnectSeconds = %d, want 15", p.ReconnectSeconds)
	}
}

// 正常終了コード1000で閉じた（自分で退出した）選手は、再接続を待たずに退出扱いにする。
func TestIntentionalLeaveIsAnnouncedImmediately(t *testing.T) {
	setReconnectGrace(t, 10*time.Second)
	srv := startTestServer(t)
	room := uniqueRoom(t)
	a, b, _, _ := joinPair(t, srv, room)

	a.conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "leave"))
	b.expect("opponent_left") // opponent_disconnected や10秒の待ちを挟まない

	// 枠が空いたので、新しい人が選手として入れる
	c := dialRoom(t, srv, room, "p-new")
	c.expectInit(1)
	b.expect("opponent_joined")
}

// サーバーが古い接続の切断に気づく前に、同じIDで接続し直してきた場合は、
// 新しい接続に置き換えて元の役割で続けられる。古い接続からの送信は転送しない。
func TestPlayerCanReplaceStillOpenConnection(t *testing.T) {
	srv := startTestServer(t)
	room := uniqueRoom(t)
	a, b, aInit, _ := joinPair(t, srv, room)

	again := dialRoom(t, srv, room, aInit.ID)
	if p := again.expectInit(1); p.ID != aInit.ID {
		t.Errorf("replaced ID = %q, want %q", p.ID, aInit.ID)
	}
	b.expect("opponent_reconnected") // 相手は状態を合わせ直すきっかけにする

	// 古い接続は閉じられ、そこからの送信は届かない
	if m, ok := a.next(2 * time.Second); ok {
		t.Fatalf("old connection should be closed, got %q", m.Type)
	}
	again.send("action", "", map[string]string{"actionType": "marker"})
	b.expect("action")
	// 古い接続が閉じても、退出や切断の扱いにならない
	b.expectNothing()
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

	// 再接続待ちの間に来た人は、選手の枠を取れず満員で断られる
	dialRoom(t, srv, room, "p-newcomer").expectRoomFull()
	b.expectNothing() // 新しい対戦は始まらない

	// 元の選手は元の役割で戻れる
	again := dialRoom(t, srv, room, aInit.ID)
	again.expectInit(1)
	b.expect("opponent_reconnected")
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

// recvType は ch から次のメッセージを読み、その種類を返します（時間切れは ""）。
func recvType(t *testing.T, ch chan []byte) string {
	t.Helper()
	select {
	case data, ok := <-ch:
		if !ok {
			return "<closed>"
		}
		var m Message
		if err := json.Unmarshal(data, &m); err != nil {
			t.Fatalf("invalid message %s: %v", data, err)
		}
		return m.Type
	case <-time.After(2 * time.Second):
		return ""
	}
}

// 送信が詰まった選手を切り離したとき、相手に切断・退出が伝わることを確認します。
// 以前は黙って選手一覧から外していたため、相手は誰もいない試合で待ち続けていました。
func TestStalledPlayerIsTreatedAsDisconnected(t *testing.T) {
	setReconnectGrace(t, 200*time.Millisecond)
	room := NewRoom(uniqueRoom(t))
	go room.Run()
	t.Cleanup(func() { close(room.done) })

	a := &Client{send: make(chan []byte, 64), room: room}
	room.register <- a
	if got := recvType(t, a.send); got != "init" {
		t.Fatalf("a: expected init, got %q", got)
	}
	// b の送信バッファは2件だけ。init と opponent_joined で埋まり、それ以降は詰まる。
	b := &Client{send: make(chan []byte, 2), room: room}
	room.register <- b
	if got := recvType(t, a.send); got != "opponent_joined" {
		t.Fatalf("a: expected opponent_joined, got %q", got)
	}

	room.mu.Lock()
	aID := a.id
	room.mu.Unlock()
	room.broadcast <- inbound{from: a, msg: Message{Type: "action", Sender: aID, Payload: json.RawMessage(`{}`)}}

	if got := recvType(t, a.send); got != "opponent_disconnected" {
		t.Fatalf("a: expected opponent_disconnected, got %q", got)
	}
	if got := recvType(t, a.send); got != "opponent_left" {
		t.Fatalf("a: expected opponent_left after grace, got %q", got)
	}

	// b の送信チャネルは閉じられている（writePump が接続を閉じる合図）
	for i := 0; i < 2; i++ {
		recvType(t, b.send)
	}
	if got := recvType(t, b.send); got != "<closed>" {
		t.Fatalf("b: send channel should be closed, got %q", got)
	}

	// b の readPump が後から退出を知らせても、二重に閉じて panic しない
	room.unregister <- departure{client: b}
	room.mu.Lock()
	defer room.mu.Unlock()
	if len(room.players) != 1 || len(room.disconnectedPlayers) != 0 {
		t.Fatalf("players=%d disconnected=%d, want 1 and 0", len(room.players), len(room.disconnectedPlayers))
	}
}
