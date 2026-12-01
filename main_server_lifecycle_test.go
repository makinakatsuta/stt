//go:build !js

package main

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// 部屋IDの確認・部屋数の上限・空き部屋の削除・応答のない接続の検知を確認するテストです。

func dialRaw(srv string, room string) (*websocket.Conn, *http.Response, error) {
	u := "ws" + strings.TrimPrefix(srv, "http") + "/ws?room=" + url.QueryEscape(room) + "&id=p-raw"
	return websocket.DefaultDialer.Dial(u, nil)
}

func TestIsValidRoomID(t *testing.T) {
	valid := []string{"lobby", "maki", "たなか", "room_1-A", strings.Repeat("あ", maxRoomIDLength)}
	for _, id := range valid {
		if !isValidRoomID(id) {
			t.Errorf("isValidRoomID(%q) = false, want true", id)
		}
	}
	invalid := []string{"", strings.Repeat("a", maxRoomIDLength+1), "a\nb", "a\x00b", "\xff"}
	for _, id := range invalid {
		if isValidRoomID(id) {
			t.Errorf("isValidRoomID(%q) = true, want false", id)
		}
	}
}

func TestInvalidRoomIDIsRejectedBeforeUpgrade(t *testing.T) {
	srv := startTestServer(t)
	before := serverInstance.RoomCount()
	for _, room := range []string{strings.Repeat("a", maxRoomIDLength+1), "line\nbreak"} {
		conn, resp, err := dialRaw(srv.URL, room)
		if err == nil {
			conn.Close()
			t.Fatalf("room %q should be rejected", room)
		}
		if resp == nil || resp.StatusCode != http.StatusBadRequest {
			t.Errorf("room %q: want HTTP 400, got %v", room, resp)
		}
	}
	if after := serverInstance.RoomCount(); after != before {
		t.Errorf("rejected room IDs must not create rooms (before %d, after %d)", before, after)
	}
}

func TestJapaneseRoomIDCanBeUsed(t *testing.T) {
	srv := startTestServer(t)
	room := "たなかの部屋-" + uniqueRoom(t)[:10]
	_, _, aInit, _ := joinPair(t, srv, url.QueryEscape(room))
	if aInit.RoomID != room {
		t.Errorf("roomId = %q, want %q", aInit.RoomID, room)
	}
}

func TestRoomCountIsLimited(t *testing.T) {
	old := maxRooms
	maxRooms = serverInstance.RoomCount() + 1
	t.Cleanup(func() { maxRooms = old })
	srv := startTestServer(t)

	dialRoom(t, srv, uniqueRoom(t), "p-first").expectInit(1)
	rejected := dialRoom(t, srv, uniqueRoom(t), "p-second")
	rejected.expect("error")
	if _, ok := rejected.next(2 * time.Second); ok {
		t.Error("connection should be closed after the error")
	}
	if got := serverInstance.RoomCount(); got != maxRooms {
		t.Errorf("room count = %d, want %d", got, maxRooms)
	}
}

func TestEmptyRoomIsRemovedAndItsLoopStops(t *testing.T) {
	setReconnectGrace(t, 100*time.Millisecond)
	srv := startTestServer(t)
	room := uniqueRoom(t)
	a := dialRoom(t, srv, room, "p-a")
	a.expectInit(1)

	serverInstance.mu.Lock()
	r := serverInstance.rooms[room]
	serverInstance.mu.Unlock()
	if r == nil {
		t.Fatal("room was not created")
	}

	a.conn.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		r.mu.Lock()
		empty := len(r.players) == 0 && len(r.disconnectedPlayers) == 0
		r.mu.Unlock()
		if empty {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("room did not become empty")
		}
		time.Sleep(20 * time.Millisecond)
	}

	serverInstance.cleanEmptyRoomsOnce()
	select {
	case <-r.done:
	default:
		t.Fatal("removed room's event loop should be told to stop")
	}
	// Run が終了していれば、register は誰にも受け取られない。
	select {
	case r.register <- &Client{}:
		t.Fatal("removed room's event loop is still running")
	case <-time.After(200 * time.Millisecond):
	}

	// 同じ部屋IDで入り直すと、新しい部屋が作られて普通に遊べる。
	joinPair(t, srv, room)
}

func TestUnresponsiveConnectionIsDetected(t *testing.T) {
	oldWait, oldPeriod := pongWait, pingPeriod
	pongWait, pingPeriod = 300*time.Millisecond, 100*time.Millisecond
	t.Cleanup(func() { pongWait, pingPeriod = oldWait, oldPeriod })
	setReconnectGrace(t, 5*time.Second)
	srv := startTestServer(t)
	room := uniqueRoom(t)

	// 受信を続ける（= ping に自動で pong を返す）クライアント
	b := dialRoom(t, srv, room, "p-b")
	b.expectInit(1)
	// 受信しない（= pong を返さない）クライアント。回線が黙って切れた状態を表す。
	silent, _, err := dialRaw(srv.URL, room)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { silent.Close() })
	b.expect("opponent_joined")

	// 応答する側は切断扱いにならず、応答しない側だけが検知される。
	b.expect("opponent_disconnected")
}
