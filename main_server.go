//go:build !js

package main

import (
	"crypto/rand"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

const appVersion = "3.31.63"

//go:embed docs/*.html docs/support/*.html docs/*.css docs/app.js docs/wasm_exec.js docs/main.wasm docs/js/*.js docs/sounds/*.m4a LICENSE
var bundledAssets embed.FS

func staticHandler() http.Handler {
	assets, err := fs.Sub(bundledAssets, "docs")
	if err != nil {
		panic(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/LICENSE", http.FileServer(http.FS(bundledAssets)))
	mux.Handle("/", http.FileServer(http.FS(assets)))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
		mux.ServeHTTP(w, r)
	})
}

// officialOrigins は公式配信サイトのオリジンです（サーバーアドレス指定でLANサーバーへ接続する場合）。
var officialOrigins = map[string]bool{
	"https://soundtabletennis.com":     true,
	"https://www.soundtabletennis.com": true,
}

// isAllowedOrigin はWebSocket接続元のOriginを検証します。
// 無関係な外部サイトが利用者のローカルサーバーへ接続することを防ぎつつ、
// 同一ホスト・localhost・LAN内アドレス・公式サイトからの接続は許可します。
func isAllowedOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true // ブラウザ以外のクライアント（Originヘッダーなし）
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	if officialOrigins[strings.ToLower(u.Scheme+"://"+u.Host)] {
		return true
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
	}
	return false
}

// isClientMessageAllowed はクライアントから受け付けるメッセージ種別を制限します。
// "error" "init" などサーバー専用の種別を相手へ偽装送信させないための許可リストです。
func isClientMessageAllowed(msgType string) bool {
	switch msgType {
	case "action", "ping":
		return true
	}
	return false
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 1024,
	CheckOrigin:     isAllowedOrigin,
}

// reconnectGrace は切断した選手の再接続を待つ時間です（テストでは短くします）。
var reconnectGrace = 15 * time.Second

// reconnectCountdownSeconds はクライアントに表示させる再接続待ちの秒数です。
func reconnectCountdownSeconds() int {
	return int(math.Ceil(reconnectGrace.Seconds()))
}

// newClientID はサーバー側で割り当てる、推測できない一意のIDを生成します。
// 時刻ベースのIDは、Windowsでは時計の刻みが粗く同時接続で重複し、
// 推測もしやすいため使わない（再接続時のなりすまし対策）。
func newClientID() string {
	return "sv-" + rand.Text()
}

// Client は接続された個々のプレイヤーを表します。
type Client struct {
	conn *websocket.Conn // WebSocketコネクション
	send chan []byte     // クライアントへ送信するメッセージのチャネル
	room *Room           // 所属している部屋
	id   string          // プレイヤーID (UUID的な文字列)
	role int             // プレイヤーの役割 (1: サーバー/Player1, 2: レシーバー/Player2)
	// sendClosed は send チャネルを閉じ済みかどうかです（部屋の mu で保護）。
	// 送信詰まりによる切り離し・再接続・猶予切れなど複数の経路から閉じられるため、二重に閉じないよう記録します。
	sendClosed bool
}

// closeSend は送信チャネルを一度だけ閉じます。呼び出し側は部屋の mu を持っていること。
// 閉じると writePump が接続を閉じ、その接続の readPump も終了します。
func (c *Client) closeSend() {
	if c.sendClosed {
		return
	}
	c.sendClosed = true
	close(c.send)
}

// Message はクライアント間で送受信されるデータの標準フォーマットです。
type Message struct {
	Type    string          `json:"type"`    // メッセージの種類 ("init", "join", "state", "action", etc.)
	Sender  string          `json:"sender"`  // 送信者のID
	Payload json.RawMessage `json:"payload"` // 任意のJSONデータ
}

// Room は対戦が行われる部屋を表します。選手は2名までで、観戦はできません。
type Room struct {
	id                  string                 // 部屋ID
	players             map[string]*Client     // 部屋に参加しているプレイヤー（最大2名）
	disconnectedPlayers map[string]*Client     // 一時切断中のプレイヤー（再接続待ち）
	reconnectTimers     map[string]*time.Timer // 再接続待ちタイマー
	register            chan *Client           // 参加用チャネル
	unregister          chan departure         // 退出用チャネル
	broadcast           chan inbound           // 選手から届いたメッセージ
	done                chan struct{}          // 部屋の削除時に閉じ、イベントループを終了させる
	mu                  sync.Mutex             // 部屋内の排他制御用
}

// departure は接続が終わったことを部屋に知らせます。
// intentional は利用者が自分で退出した（正常終了コード1000で閉じた）ことを表し、
// その場合は再接続を待たずに相手へ退出を知らせます。
type departure struct {
	client      *Client
	intentional bool
}

// inbound は選手の接続から届いたメッセージです。
// 送信元の接続も持たせ、同じIDの新しい接続に置き換わった古い接続からの送信を転送しないようにします。
type inbound struct {
	from *Client
	msg  Message
}

// NewRoom は新しい対戦部屋を作成します。
func NewRoom(id string) *Room {
	return &Room{
		id:                  id,
		players:             make(map[string]*Client),
		disconnectedPlayers: make(map[string]*Client),
		reconnectTimers:     make(map[string]*time.Timer),
		register:            make(chan *Client),
		unregister:          make(chan departure),
		broadcast:           make(chan inbound),
		done:                make(chan struct{}),
	}
}

// Run は部屋のイベントループを開始します。登録、退出、メッセージの転送を処理します。
func (r *Room) Run() {
	for {
		select {
		case <-r.done:
			// 部屋が削除された（CleanEmptyRooms）。イベントループを終了する。
			return
		case client := <-r.register:
			r.mu.Lock()
			r.handleRegister(client)
			r.mu.Unlock()
		case d := <-r.unregister:
			r.mu.Lock()
			r.handleDeparture(d)
			r.mu.Unlock()
		case in := <-r.broadcast:
			r.mu.Lock()
			r.handleInbound(in)
			r.mu.Unlock()
		}
	}
}

// sendInit は本人に役割・部屋・IDと、再接続を待つ秒数を知らせます（r.mu を持って呼ぶ）。
func (r *Room) sendInit(client *Client) {
	initPayload, _ := json.Marshal(map[string]interface{}{
		"role":             client.role,
		"roomId":           r.id,
		"id":               client.id,
		"reconnectSeconds": reconnectCountdownSeconds(),
	})
	client.send <- mustMarshal(Message{Type: "init", Sender: "server", Payload: initPayload})
}

// rejectRoomFull は満員を知らせて接続を閉じます（r.mu を持って呼ぶ）。
func (r *Room) rejectRoomFull(client *Client) {
	log.Printf("Room %s is full. Rejecting %s", r.id, client.id)
	errPayload, _ := json.Marshal(map[string]string{"message": "Room is full"})
	client.send <- mustMarshal(Message{Type: "error", Sender: "server", Payload: errPayload})
	// 送信チャネルを閉じると、writePump がエラーを送り終えてから接続を閉じる
	client.closeSend()
}

// handleRegister は新しい接続を部屋に入れます（r.mu を持って呼ぶ）。
func (r *Room) handleRegister(client *Client) {
	// --- 再接続：切断して再接続待ちになっている選手が、同じIDで戻ってきた ---
	if disconnected, ok := r.disconnectedPlayers[client.id]; ok {
		log.Printf("Player %s reconnected to room %s", client.id, r.id)
		if timer, timerOk := r.reconnectTimers[client.id]; timerOk {
			timer.Stop()
			delete(r.reconnectTimers, client.id)
		}
		delete(r.disconnectedPlayers, client.id)
		// 古い接続の writePump を終了させる（閉じないと goroutine が残り続ける）
		disconnected.closeSend()
		r.resumePlayer(client, disconnected.role)
		return
	}

	// --- 置き換え：サーバーが古い接続の切断にまだ気づかないうちに、同じIDで接続し直してきた ---
	// （Wi-Fi とモバイル回線の切り替えなど）。IDはサーバーが発行した推測できない値なので、
	// 本人の接続として古い接続と入れ替える。
	if old, ok := r.players[client.id]; ok {
		log.Printf("Player %s replaced its connection in room %s", client.id, r.id)
		old.closeSend()
		r.resumePlayer(client, old.role)
		return
	}

	// 新規接続: セキュリティ強化のためサーバー側でIDを生成する。
	// クライアントが指定してきたIDは上書きされる。
	// これにより、切断済みプレイヤーのIDを第三者が詐称して
	// セッションを乗っ取るリスクを低減する。
	client.id = newClientID()

	// 選手枠（接続中＋再接続待ち）が2つとも埋まっていれば断る。
	// 再接続待ちの選手の枠を、新しく来た人が奪わないようにする。
	if len(r.players)+len(r.disconnectedPlayers) >= 2 {
		r.rejectRoomFull(client)
		return
	}

	// 役割の割り当て (空いている役割を割り当てる)
	client.role = 1
	for _, p := range r.players {
		if p.role == 1 {
			client.role = 2
		}
	}
	for _, p := range r.disconnectedPlayers {
		if p.role == 1 {
			client.role = 2
		}
	}
	r.players[client.id] = client
	log.Printf("Player %s joined room %s. Total players in room: %d", client.id, r.id, len(r.players))
	r.sendInit(client)

	// 相手プレイヤーがいる場合は、お互いに相手の参加を通知
	if len(r.players) == 2 {
		log.Printf("Match ready in Room %s! Notifying players...", r.id)
		for _, p := range r.players {
			oppRole := 2
			if p.role == 2 {
				oppRole = 1
			}
			notifyClients(map[string]*Client{p.id: p}, "opponent_joined", map[string]interface{}{
				"opponentJoined": true,
				"opponentRole":   oppRole,
			})
		}
	}
}

// resumePlayer は戻ってきた選手を元の役割で部屋に戻し、本人と相手に知らせます（r.mu を持って呼ぶ）。
// 相手は、試合の状態を合わせ直すきっかけとして opponent_reconnected を受け取ります。
func (r *Room) resumePlayer(client *Client, role int) {
	client.role = role
	r.players[client.id] = client
	r.sendInit(client)
	for id, p := range r.players {
		if id != client.id {
			notifyClients(map[string]*Client{id: p}, "opponent_reconnected", map[string]string{"message": "Opponent reconnected"})
		}
	}
}

// handleDeparture は接続が終わったときの処理です（r.mu を持って呼ぶ）。
func (r *Room) handleDeparture(d departure) {
	client := d.client
	// 同じIDの新しい接続に置き換わった古い接続や、満員で断った接続は、部屋の選手ではない。
	if p, ok := r.players[client.id]; !ok || p != client {
		return
	}
	if d.intentional {
		// 利用者が自分で退出した。再接続は来ないので、待たずに相手へ知らせる。
		log.Printf("Player %s left room %s", client.id, r.id)
		delete(r.players, client.id)
		client.closeSend()
		r.notifyPlayers("opponent_left", map[string]string{"message": "Opponent left"})
		return
	}
	// --- Feature #14: プレイヤー切断時の再接続猶予処理 ---
	log.Printf("Player %s disconnected from room %s. Waiting %v for reconnect...", client.id, r.id, reconnectGrace)
	r.startReconnectWait(client)
}

// handleInbound は選手から届いたメッセージを処理します（r.mu を持って呼ぶ）。
func (r *Room) handleInbound(in inbound) {
	// 部屋の今の選手からの送信だけを扱う（置き換え前の古い接続などは無視）
	if p, ok := r.players[in.msg.Sender]; !ok || p != in.from {
		return
	}

	// ping メッセージは broadcast せず、送信者本人に pong を返す（sendTime をそのまま返す）
	if in.msg.Type == "ping" {
		notifyClients(map[string]*Client{in.from.id: in.from}, "pong", in.msg.Payload)
		return
	}

	// それ以外は部屋内の相手プレイヤーに転送
	message := mustMarshal(in.msg)
	for id, p := range r.players {
		if id == in.msg.Sender {
			continue
		}
		select {
		case p.send <- message:
		default:
			// 送信が詰まった選手（電波が悪い・アプリが裏に回ったなど）は接続を切り、
			// 通常の切断と同じく再接続待ちにする。黙って外すと相手に何も伝わらず、
			// 相手は誰もいない試合で待ち続けてしまう。
			log.Printf("Player %s in room %s is not receiving messages. Disconnecting.", id, r.id)
			p.closeSend()
			r.startReconnectWait(p)
		}
	}
}

// startReconnectWait は選手を再接続待ちに移し、残りの人へ知らせ、猶予切れのタイマーを仕掛けます。
// 呼び出し側は r.mu を持っていること。猶予内に同じIDで戻らなければ退出扱いにします。
func (r *Room) startReconnectWait(client *Client) {
	r.disconnectedPlayers[client.id] = client
	delete(r.players, client.id)

	// 残っている相手プレイヤーに切断を通知（カウントダウン付き）
	r.notifyPlayers("opponent_disconnected", map[string]interface{}{
		"message":   "Opponent disconnected",
		"countdown": reconnectCountdownSeconds(),
	})

	disconnectedClientId := client.id
	r.reconnectTimers[client.id] = time.AfterFunc(reconnectGrace, func() {
		r.mu.Lock()
		defer r.mu.Unlock()

		// タイマー発火時点でまだ disconnectedPlayers にいれば、完全に退出処理
		dc, stillDisconnected := r.disconnectedPlayers[disconnectedClientId]
		if !stillDisconnected {
			return
		}
		log.Printf("Player %s did not reconnect in time. Removing from room %s.", disconnectedClientId, r.id)
		dc.closeSend()
		delete(r.disconnectedPlayers, disconnectedClientId)
		delete(r.reconnectTimers, disconnectedClientId)

		// 残った相手プレイヤーに完全退出を通知
		r.notifyPlayers("opponent_left", map[string]string{"message": "Opponent left"})
	})
}

// notifyPlayers は接続中の選手全員にサーバーからの通知を送ります（r.mu を持って呼ぶ）。
func (r *Room) notifyPlayers(msgType string, payload interface{}) {
	notifyClients(r.players, msgType, payload)
}

// notifyClients はサーバーからの通知を送ります。payload が json.RawMessage ならそのまま使います。
// 送信待ちが詰まっている相手は待たずに飛ばし、部屋全体が止まらないようにします。
func notifyClients(clients map[string]*Client, msgType string, payload interface{}) {
	raw, ok := payload.(json.RawMessage)
	if !ok {
		raw, _ = json.Marshal(payload)
	}
	data := mustMarshal(Message{Type: msgType, Sender: "server", Payload: raw})
	for _, c := range clients {
		if c.sendClosed {
			continue
		}
		select {
		case c.send <- data:
		default:
		}
	}
}

// Server はすべての部屋を管理するゲームサーバーです。
type Server struct {
	rooms map[string]*Room // 部屋ID -> 部屋のマップ
	mu    sync.Mutex       // サーバー全体の排他制御用
}

var serverInstance = &Server{
	rooms: make(map[string]*Room),
}

// maxRooms は同時に存在できる部屋の上限です。好きな部屋IDで接続を繰り返して
// 部屋（とイベントループ）を際限なく作らせ、メモリを使い切らせることを防ぎます。
var maxRooms = 100

// maxRoomIDLength は部屋IDの最大文字数です（日本語も使えるよう文字数で数える）。
const maxRoomIDLength = 64

// maxClientIDLength はクライアントが送ってくる再接続用IDの最大長です。
const maxClientIDLength = 64

// isValidRoomID は部屋IDの長さと文字を確認します。
// 利用者が日本語などで部屋IDを付けられるよう文字の種類は制限せず、制御文字だけを拒否します。
func isValidRoomID(id string) bool {
	if id == "" || !utf8.ValidString(id) || utf8.RuneCountInString(id) > maxRoomIDLength {
		return false
	}
	for _, r := range id {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// errTooManyRooms は部屋数が上限に達しているときのエラーです。
var errTooManyRooms = errors.New("too many rooms")

// Join は部屋を取得（なければ作成）し、クライアントを登録します。
// 部屋の取得と登録をサーバー全体のロックの中で行うため、登録の直前に
// CleanEmptyRooms が部屋を削除して、誰もいない部屋に入ってしまうことがありません。
func (s *Server) Join(roomID string, client *Client) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	room, ok := s.rooms[roomID]
	if !ok {
		if len(s.rooms) >= maxRooms {
			return errTooManyRooms
		}
		room = NewRoom(roomID)
		s.rooms[roomID] = room
		go room.Run() // 部屋ごとのイベントループをゴルーチンで起動
		log.Printf("Created new room: %q", roomID)
	}
	client.room = room
	room.register <- client
	return nil
}

// RoomCount は現在の部屋数を返します。
func (s *Server) RoomCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.rooms)
}

// CleanEmptyRooms は定期的に空になった部屋をクリーンアップしてメモリを節約します。
func (s *Server) CleanEmptyRooms() {
	for {
		time.Sleep(30 * time.Second)
		s.cleanEmptyRoomsOnce()
	}
}

// cleanEmptyRoomsOnce は空の部屋を削除し、その部屋のイベントループを終了させます。
func (s *Server) cleanEmptyRoomsOnce() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, room := range s.rooms {
		room.mu.Lock()
		if len(room.players) == 0 && len(room.disconnectedPlayers) == 0 {
			log.Printf("Cleaning up empty room: %q", id)
			delete(s.rooms, id)
			// イベントループ（Room.Run）を終了させる。閉じないと部屋ごとに処理が残り続ける。
			close(room.done)
		}
		room.mu.Unlock()
	}
}

// 接続の生存確認（ping/pong）の時間設定です。
// 応答のない接続（回線切り替えなどで黙って切れたもの）を検知し、再接続待ちに移します。
var (
	writeWait  = 10 * time.Second    // 1回の書き込みにかけられる時間
	pongWait   = 60 * time.Second    // 相手からの応答を待つ時間
	pingPeriod = (pongWait * 9) / 10 // ping を送る間隔（pongWait より短くする）
)

// readPump は WebSocket からメッセージを読み込み、Room のイベントループへ流します。
func (c *Client) readPump() {
	intentional := false
	defer func() {
		// 部屋がすでに削除されていても止まらないよう、done も待つ
		select {
		case c.room.unregister <- departure{client: c, intentional: intentional}:
		case <-c.room.done:
		}
		c.conn.Close()
	}()

	c.conn.SetReadLimit(512 * 1024) // 最大メッセージサイズ
	// 一定時間なにも届かない接続は切れたものとみなす（pong を受け取るたびに延長）
	c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	for {
		_, message, err := c.conn.ReadMessage()
		if err != nil {
			// クライアントは自分で退出するとき（メニューに戻る・マッチングのキャンセル）に
			// 正常終了コード1000で閉じる。それ以外の切れ方は再接続を待つ。
			intentional = websocket.IsCloseError(err, websocket.CloseNormalClosure)
			if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("error: %v", err)
			}
			break
		}

		// id は部屋のイベントループが登録時に書き換えるため、ロックして読む。
		c.room.mu.Lock()
		senderID := c.id
		c.room.mu.Unlock()

		// メッセージをパースして送信者IDを埋め込む
		var msg Message
		if err := json.Unmarshal(message, &msg); err != nil {
			continue
		}
		if !isClientMessageAllowed(msg.Type) {
			log.Printf("Dropped disallowed message type %q from %s", msg.Type, senderID)
			continue
		}
		msg.Sender = senderID
		select {
		case c.room.broadcast <- inbound{from: c, msg: msg}:
		case <-c.room.done:
			return
		}
	}
}

// writePump は Client の送信チャネルからメッセージを取り出し、WebSocket へ書き込みます。
func (c *Client) writePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		c.conn.Close()
	}()
	for {
		select {
		case <-ticker.C:
			// 生存確認の ping を送る。ブラウザは自動で pong を返す。
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		case message, ok := <-c.send:
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				// チャンネルがクローズされた場合は切断処理
				c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}

			w, err := c.conn.NextWriter(websocket.TextMessage)
			if err != nil {
				return
			}
			w.Write(message)

			// 詰まっているメッセージがあればまとめて送る
			n := len(c.send)
			for i := 0; i < n; i++ {
				w.Write([]byte{'\n'})
				w.Write(<-c.send)
			}

			if err := w.Close(); err != nil {
				return
			}
		}
	}
}

// serveWs は WebSocket 接続要求をハンドリングします。
func serveWs(w http.ResponseWriter, r *http.Request) {
	// クエリパラメータから部屋IDとプレイヤーIDを取得します。
	// 部屋IDがなければ共通ロビーに入ります。
	roomId := r.URL.Query().Get("room")
	if roomId == "" {
		roomId = "lobby" // デフォルトのロビー
	}
	if !isValidRoomID(roomId) {
		http.Error(w, "invalid room id", http.StatusBadRequest)
		return
	}
	// 再接続用のID。新規接続ではサーバー側で付け直すため、長すぎるものは無視する。
	clientId := r.URL.Query().Get("id")
	if clientId == "" || len(clientId) > maxClientIDLength {
		clientId = fmt.Sprintf("p-%d", time.Now().UnixNano()) // 簡易的なID生成
	}

	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Println("WebSocket Upgrade Error:", err)
		return
	}

	log.Printf("Incoming WS Connection: ClientID=%q, RoomID=%q", clientId, roomId)

	client := &Client{
		conn: conn,
		send: make(chan []byte, 256),
		id:   clientId,
	}

	if err := serverInstance.Join(roomId, client); err != nil {
		log.Printf("Rejected connection to room %q: %v", roomId, err)
		errPayload, _ := json.Marshal(map[string]string{"message": "Server is busy"})
		conn.SetWriteDeadline(time.Now().Add(writeWait))
		conn.WriteMessage(websocket.TextMessage, mustMarshal(Message{Type: "error", Sender: "server", Payload: errPayload}))
		conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "too many rooms"))
		conn.Close()
		return
	}

	// 読み書きの処理をそれぞれ別ゴルーチンで開始します
	go client.writePump()
	go client.readPump()
}

// ユーティリティ: Message構造体をシリアライズする際のラッパー
func mustMarshal(v interface{}) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		log.Panic(err)
	}
	return b
}

// openBrowser は指定されたURLをシステムのデフォルトブラウザで開きます。
func openBrowser(url string) {
	var err error
	switch runtime.GOOS {
	case "linux":
		err = exec.Command("xdg-open", url).Start()
	case "windows":
		// Windows環境でブラウザを開くコマンド
		err = exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	case "darwin":
		err = exec.Command("open", url).Start()
	default:
		err = fmt.Errorf("unsupported platform: %s", runtime.GOOS)
	}
	if err != nil {
		log.Printf("Failed to open browser: %v", err)
	}
}

func main() {
	showVersion := flag.Bool("version", false, "Print the application version and exit")
	noBrowser := flag.Bool("no-browser", false, "Start without opening a browser")
	listenAddress := flag.String("listen", ":8080", "HTTP listen address")
	flag.Parse()
	if *showVersion {
		fmt.Printf("STT v%s\n", appVersion)
		return
	}

	// 画面・音源・WASMを実行ファイルから配信し、外部フォルダーを不要にする。
	http.Handle("/", staticHandler())

	// WebSocket エンドポイントの登録
	http.HandleFunc("/ws", serveWs)

	// バックグラウンドで空き部屋のクリーンアップ処理を起動
	go serverInstance.CleanEmptyRooms()

	// サーバーの起動
	// 8080 が使用中でも起動できるよう、空きポートへフォールバックする。
	listener, err := net.Listen("tcp", *listenAddress)
	if err != nil && *listenAddress == ":8080" {
		log.Printf("Port 8080 is unavailable; selecting a free port: %v", err)
		listener, err = net.Listen("tcp", ":0")
		if err != nil {
			log.Fatal("Failed to find an available port: ", err)
		}
	}
	defer listener.Close()
	actualPort := listener.Addr().(*net.TCPAddr).Port
	localURL := fmt.Sprintf("http://localhost:%d", actualPort)
	log.Printf("STT v%s Game Server starting on %s", appVersion, localURL)

	// LAN内のIPアドレスを取得してスマホ向けURLを表示
	if ifaces, err := net.Interfaces(); err == nil {
		log.Println("==================================================")
		log.Println("📱 スマホからアクセスするには以下のURLをブラウザで開いてください:")
		for _, iface := range ifaces {
			// ループバックや無効なインターフェースはスキップ
			if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, err := iface.Addrs()
			if err != nil {
				continue
			}
			for _, addr := range addrs {
				var ip net.IP
				switch v := addr.(type) {
				case *net.IPNet:
					ip = v.IP
				case *net.IPAddr:
					ip = v.IP
				}
				// IPv4のみ表示
				if ip == nil || ip.IsLoopback() || ip.To4() == nil {
					continue
				}
				log.Printf("   👉 http://%s:%d", ip.String(), actualPort)
			}
		}
		log.Println("==================================================")
	}

	// サーバーが正常に起動してからブラウザを自動で開く (別スレッド)
	go func() {
		time.Sleep(200 * time.Millisecond) // サーバーソケットが完全にListenするのを待つ
		if !*noBrowser {
			openBrowser(localURL)
		}
	}()

	if err := http.Serve(listener, nil); err != nil {
		log.Fatal("HTTP server stopped: ", err)
	}
}
