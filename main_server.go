//go:build !js

package main

import (
	"crypto/rand"
	"embed"
	"encoding/json"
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

	"github.com/gorilla/websocket"
)

const appVersion = "3.31.59"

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
var reconnectGrace = 5 * time.Second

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
	role int             // プレイヤーの役割 (1: サーバー/Player1, 2: レシーバー/Player2, 3: 観戦者/Observer)
}

// Message はクライアント間で送受信されるデータの標準フォーマットです。
type Message struct {
	Type    string          `json:"type"`    // メッセージの種類 ("init", "join", "state", "action", etc.)
	Sender  string          `json:"sender"`  // 送信者のID
	Payload json.RawMessage `json:"payload"` // 任意のJSONデータ
}

// Room は対戦が行われる部屋を表します。
type Room struct {
	id                  string                 // 部屋ID
	players             map[string]*Client     // 部屋に参加しているプレイヤー（最大2名）
	observers           map[string]*Client     // 観戦者マップ（最大5名）
	disconnectedPlayers map[string]*Client     // 一時切断中のプレイヤー（再接続待ち）
	reconnectTimers     map[string]*time.Timer // 再接続待ちタイマー
	register            chan *Client           // 参加用チャネル
	unregister          chan *Client           // 退出用チャネル
	broadcast           chan []byte            // ブロードキャスト用チャネル
	mu                  sync.Mutex             // 部屋内の排他制御用
}

// NewRoom は新しい対戦部屋を作成します。
func NewRoom(id string) *Room {
	return &Room{
		id:                  id,
		players:             make(map[string]*Client),
		observers:           make(map[string]*Client),
		disconnectedPlayers: make(map[string]*Client),
		reconnectTimers:     make(map[string]*time.Timer),
		register:            make(chan *Client),
		unregister:          make(chan *Client),
		broadcast:           make(chan []byte),
	}
}

// Run は部屋のイベントループを開始します。登録、退出、メッセージの転送を処理します。
func (r *Room) Run() {
	for {
		select {
		case client := <-r.register:
			r.mu.Lock()

			// --- Feature #14: 再接続チェック ---
			// 同じclientIdが切断待ち状態にある場合は再接続として扱う
			if disconnected, ok := r.disconnectedPlayers[client.id]; ok {
				log.Printf("Player %s reconnected to room %s", client.id, r.id)

				// タイマーをキャンセル
				if timer, timerOk := r.reconnectTimers[client.id]; timerOk {
					timer.Stop()
					delete(r.reconnectTimers, client.id)
				}

				// 新しいコネクションで既存のclientを更新（役割を引き継ぐ）
				client.role = disconnected.role
				r.players[client.id] = client
				delete(r.disconnectedPlayers, client.id)

				// 本人に初期化情報を送信
				initPayload, _ := json.Marshal(map[string]interface{}{
					"role":   client.role,
					"roomId": r.id,
					"id":     client.id,
				})
				client.send <- mustMarshal(Message{Type: "init", Sender: "server", Payload: initPayload})

				// 相手に再接続を通知
				for id, p := range r.players {
					if id != client.id {
						reconnPayload, _ := json.Marshal(map[string]string{"message": "Opponent reconnected"})
						select {
						case p.send <- mustMarshal(Message{Type: "opponent_reconnected", Sender: "server", Payload: reconnPayload}):
						default:
						}
					}
				}
				// 観戦者にも再接続を通知
				for _, obs := range r.observers {
					reconnPayload, _ := json.Marshal(map[string]string{"message": "Player reconnected"})
					select {
					case obs.send <- mustMarshal(Message{Type: "opponent_reconnected", Sender: "server", Payload: reconnPayload}):
					default:
					}
				}

				r.mu.Unlock()
				continue
			}

			// 新規接続: セキュリティ強化のためサーバー側でIDを生成する。
			// クライアントが指定してきたIDは上書きされる。
			// これにより、切断済みプレイヤーのIDを第三者が詐称して
			// セッションを乗っ取るリスクを低減する。
			client.id = newClientID()

			// --- Feature #15: 観戦者モード ---
			// 選手枠（接続中＋再接続待ち）が2つとも埋まっている場合は観戦者として参加。
			// 再接続待ちの選手の枠を、新しく来た人が奪わないようにする。
			if len(r.players)+len(r.disconnectedPlayers) >= 2 {
				// 観戦者数の上限チェック（最大5名）
				if len(r.observers) >= 5 {
					log.Printf("Room %s observer slots full. Rejecting Observer %s", r.id, client.id)
					errPayload, _ := json.Marshal(map[string]string{"message": "Observer slots full"})
					client.send <- mustMarshal(Message{Type: "error", Sender: "server", Payload: errPayload})
					// 送信チャネルを閉じると、writePump がエラーを送り終えてから接続を閉じる
					close(client.send)
					r.mu.Unlock()
					continue
				}

				// 観戦者として追加
				client.role = 3
				r.observers[client.id] = client
				log.Printf("Observer %s joined room %s. Total observers: %d", client.id, r.id, len(r.observers))

				// 本人に観戦者として初期化情報を送信
				initPayload, _ := json.Marshal(map[string]interface{}{
					"role":   3,
					"roomId": r.id,
					"id":     client.id,
				})
				client.send <- mustMarshal(Message{Type: "init", Sender: "server", Payload: initPayload})

				r.mu.Unlock()
				continue
			}

			// 通常のプレイヤー参加処理
			// 部屋には最大2人まで参加可能
			if len(r.players) < 2 {
				r.players[client.id] = client
				log.Printf("Player %s joined room %s. Total players in room: %d", client.id, r.id, len(r.players))

				// 役割の割り当て (空いている役割を割り当てる)
				role1Taken := false
				for _, p := range r.players {
					if p.role == 1 {
						role1Taken = true
					}
				}
				for _, p := range r.disconnectedPlayers {
					if p.role == 1 {
						role1Taken = true
					}
				}
				if !role1Taken {
					client.role = 1
				} else {
					client.role = 2
				}

				// 本人に初期化情報を送信
				initPayload, _ := json.Marshal(map[string]interface{}{
					"role":   client.role,
					"roomId": r.id,
					"id":     client.id,
				})
				client.send <- mustMarshal(Message{Type: "init", Sender: "server", Payload: initPayload})

				// 相手プレイヤーがいる場合は、お互いに相手の参加を通知
				if len(r.players) == 2 {
					log.Printf("Match ready in Room %s! Notifying players...", r.id)
					for _, p := range r.players {
						oppRole := 2
						if p.role == 2 {
							oppRole = 1
						}
						joinPayload, _ := json.Marshal(map[string]interface{}{
							"opponentJoined": true,
							"opponentRole":   oppRole,
						})
						p.send <- mustMarshal(Message{Type: "opponent_joined", Sender: "server", Payload: joinPayload})
					}
				}
			} else {
				// 満員の場合はエラーメッセージを返す（通常はここに来ないはず）
				log.Printf("Room %s is full (currently %d players). Rejecting Player %s", r.id, len(r.players), client.id)
				errPayload, _ := json.Marshal(map[string]string{"message": "Room is full"})
				client.send <- mustMarshal(Message{Type: "error", Sender: "server", Payload: errPayload})
				// 送信チャネルを閉じると、writePump がエラーを送り終えてから接続を閉じる
				close(client.send)
			}
			r.mu.Unlock()

		case client := <-r.unregister:
			r.mu.Lock()

			// --- Feature #15: 観戦者の退出処理 ---
			if _, isObserver := r.observers[client.id]; isObserver {
				delete(r.observers, client.id)
				close(client.send)
				log.Printf("Observer %s left room %s", client.id, r.id)
				r.mu.Unlock()
				continue
			}

			// --- Feature #14: プレイヤー切断時の再接続猶予処理 ---
			if _, ok := r.players[client.id]; ok {
				// プレイヤーを切断済みマップへ移動（まだ削除しない）
				r.disconnectedPlayers[client.id] = client
				delete(r.players, client.id)
				log.Printf("Player %s disconnected from room %s. Waiting %v for reconnect...", client.id, r.id, reconnectGrace)

				// 残っている相手プレイヤーに切断を通知（カウントダウン付き）
				for _, p := range r.players {
					discPayload, _ := json.Marshal(map[string]interface{}{
						"message":   "Opponent disconnected",
						"countdown": reconnectCountdownSeconds(),
					})
					select {
					case p.send <- mustMarshal(Message{Type: "opponent_disconnected", Sender: "server", Payload: discPayload}):
					default:
					}
				}
				// 観戦者にも通知
				for _, obs := range r.observers {
					discPayload, _ := json.Marshal(map[string]interface{}{
						"message":   "Player disconnected",
						"countdown": reconnectCountdownSeconds(),
					})
					select {
					case obs.send <- mustMarshal(Message{Type: "opponent_disconnected", Sender: "server", Payload: discPayload}):
					default:
					}
				}

				// 5秒後のタイムアウト処理
				disconnectedClientId := client.id
				timer := time.AfterFunc(reconnectGrace, func() {
					r.mu.Lock()
					defer r.mu.Unlock()

					// タイマー発火時点でまだ disconnectedPlayers にいれば、完全に退出処理
					if dc, stillDisconnected := r.disconnectedPlayers[disconnectedClientId]; stillDisconnected {
						log.Printf("Player %s did not reconnect in time. Removing from room %s.", disconnectedClientId, r.id)
						close(dc.send)
						delete(r.disconnectedPlayers, disconnectedClientId)
						delete(r.reconnectTimers, disconnectedClientId)

						// 残った相手プレイヤーに完全退出を通知
						for _, p := range r.players {
							leavePayload, _ := json.Marshal(map[string]string{"message": "Opponent left"})
							select {
							case p.send <- mustMarshal(Message{Type: "opponent_left", Sender: "server", Payload: leavePayload}):
							default:
							}
						}
						// 観戦者にも通知
						for _, obs := range r.observers {
							leavePayload, _ := json.Marshal(map[string]string{"message": "Player left"})
							select {
							case obs.send <- mustMarshal(Message{Type: "opponent_left", Sender: "server", Payload: leavePayload}):
							default:
							}
						}
					}
				})
				r.reconnectTimers[client.id] = timer
			}
			// 部屋が空になったらマネージャー側で削除されるようにします
			r.mu.Unlock()

		case message := <-r.broadcast:
			// メッセージをパースして種類に応じて処理を分岐する
			var msg Message
			if err := json.Unmarshal(message, &msg); err == nil {

				// ping メッセージは broadcast せず、送信者本人に pong を返す
				if msg.Type == "ping" {
					r.mu.Lock()
					if sender, ok := r.players[msg.Sender]; ok {
						pongPayload := msg.Payload // sendTime をそのまま返す
						select {
						case sender.send <- mustMarshal(Message{Type: "pong", Sender: "server", Payload: pongPayload}):
						default:
						}
					}
					r.mu.Unlock()
					continue
				}

				// それ以外は部屋内の全プレイヤーに転送 (送信者以外)
				r.mu.Lock()
				// 選手として登録されていない送信者（参加を拒否された接続など）は転送しない
				if _, isPlayer := r.players[msg.Sender]; !isPlayer {
					r.mu.Unlock()
					continue
				}
				for id, p := range r.players {
					if id != msg.Sender {
						select {
						case p.send <- message:
						default:
							close(p.send)
							delete(r.players, id)
						}
					}
				}
				// --- Feature #15: 観戦者にも転送 ---
				for id, obs := range r.observers {
					select {
					case obs.send <- message:
					default:
						close(obs.send)
						delete(r.observers, id)
					}
				}
				r.mu.Unlock()
			}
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

// GetOrCreateRoom は指定されたIDの部屋を取得するか、存在しない場合は新しく作成します。
func (s *Server) GetOrCreateRoom(id string) *Room {
	s.mu.Lock()
	defer s.mu.Unlock()

	room, ok := s.rooms[id]
	if !ok {
		room = NewRoom(id)
		s.rooms[id] = room
		go room.Run() // 部屋ごとのイベントループをゴルーチンで起動
		log.Printf("Created new room: %s", id)
	}
	return room
}

// CleanEmptyRooms は定期的に空になった部屋をクリーンアップしてメモリを節約します。
func (s *Server) CleanEmptyRooms() {
	for {
		time.Sleep(30 * time.Second)
		s.mu.Lock()
		for id, room := range s.rooms {
			room.mu.Lock()
			if len(room.players) == 0 && len(room.observers) == 0 && len(room.disconnectedPlayers) == 0 {
				log.Printf("Cleaning up empty room: %s", id)
				delete(s.rooms, id)
				// チャネルのクローズ等はGCに任せます
			}
			room.mu.Unlock()
		}
		s.mu.Unlock()
	}
}

// readPump は WebSocket からメッセージを読み込み、Room のブロードキャストチャネルへ流します。
func (c *Client) readPump() {
	defer func() {
		c.room.unregister <- c
		c.conn.Close()
	}()

	c.conn.SetReadLimit(512 * 1024) // 最大メッセージサイズ
	// ポン応答の設定など、接続維持のヘルスチェックを設定可能ですが、ここではシンプルにします。

	for {
		_, message, err := c.conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("error: %v", err)
			}
			break
		}

		// id と role は部屋のイベントループが登録時に書き換えるため、ロックして読む。
		c.room.mu.Lock()
		senderID, role := c.id, c.role
		c.room.mu.Unlock()

		// --- Feature #15: 観戦者はメッセージを送信できない（ドロップ） ---
		if role == 3 {
			continue
		}

		// メッセージをパースして送信者IDを埋め込む
		var msg Message
		if err := json.Unmarshal(message, &msg); err == nil {
			if !isClientMessageAllowed(msg.Type) {
				log.Printf("Dropped disallowed message type %q from %s", msg.Type, senderID)
				continue
			}
			msg.Sender = senderID
			rawMsg, err := json.Marshal(msg)
			if err == nil {
				c.room.broadcast <- rawMsg
			}
		}
	}
}

// writePump は Client の送信チャネルからメッセージを取り出し、WebSocket へ書き込みます。
func (c *Client) writePump() {
	defer func() {
		c.conn.Close()
	}()
	for {
		select {
		case message, ok := <-c.send:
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
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Println("WebSocket Upgrade Error:", err)
		return
	}

	// クエリパラメータから部屋IDとプレイヤーIDを取得します。
	// なければ自動でデフォルトルームやランダムな部屋を割り当てます。
	roomId := r.URL.Query().Get("room")
	if roomId == "" {
		roomId = "lobby" // デフォルトのロビー
	}
	clientId := r.URL.Query().Get("id")
	if clientId == "" {
		clientId = fmt.Sprintf("p-%d", time.Now().UnixNano()) // 簡易的なID生成
	}

	log.Printf("Incoming WS Connection: ClientID=%s, RoomID=%s", clientId, roomId)
	room := serverInstance.GetOrCreateRoom(roomId)

	client := &Client{
		conn: conn,
		send: make(chan []byte, 256),
		room: room,
		id:   clientId,
	}

	room.register <- client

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
