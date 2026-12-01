// 再接続を試みる時間の既定値（サーバーが init で reconnectSeconds を知らせてくれば、そちらを使う）
const DEFAULT_RECONNECT_SECONDS = 15;
// 再接続に失敗したとき、次に試すまでの間隔
const RECONNECT_RETRY_MS = 1000;
// 自分で退出するときの終了コード。サーバーはこのコードなら再接続を待たずに相手へ退出を知らせる。
const CLOSE_NORMAL = 1000;

export class NetworkSystem {
  constructor(onMessageCallback) {
    this.ws = null;
    this.clientId = 'p-' + Math.random().toString(36).slice(2, 11);
    this.roomId = '';
    this.serverAddr = '';
    this.onMessage = onMessageCallback;
    this.onDisconnect = null;
    this.onError = null;
    // 通信が切れて自動で再接続を始めたとき／再接続できたときに呼ばれる
    this.onConnectionLost = null;
    this.onReconnected = null;
    this.pingInterval = null;
    this.latency = 0;
    // パドル同期のスロットル用（30ms 以内の重複送信を防止）
    this.paddleLastSent = 0;
    // 改善②: onerror → onclose の二重発火によるダブル quitGame を防ぐフラグ
    this.disconnectHandled = false;
    // サーバーから init を受け取り、部屋の選手として登録された後かどうか（再接続の対象になる）
    this.sessionEstablished = false;
    this.reconnectSeconds = DEFAULT_RECONNECT_SECONDS;
    this.reconnecting = false;
    this.reconnectDeadline = 0;
    this.reconnectRetryTimer = null;
    this.reconnectGiveUpTimer = null;
  }

  /**
   * WebSocketサーバーへ接続します（新しい対戦の待ち合わせ）。
   * @param {string} roomId 部屋ID
   * @param {string} serverAddr ユーザーが手入力したサーバーアドレス (例: http://192.168.1.15:8080)
   */
  connect(roomId, serverAddr) {
    // 前の接続や再接続の試みが残っていれば止める
    this.disconnect();
    this.roomId = roomId || 'lobby';
    this.serverAddr = serverAddr || '';
    this.open();
  }

  buildUrl() {
    let proto = 'ws:';
    let host = 'localhost:8080'; // デフォルトのフォールバック
    const serverAddr = this.serverAddr;

    if (serverAddr && serverAddr.trim() !== '') {
      // ユーザーが明示的にサーバーアドレスを指定した場合はそちらを優先する
      try {
        const url = new URL(serverAddr.trim());
        proto = url.protocol === 'https:' ? 'wss:' : 'ws:';
        host = url.host;
        console.log(`Using user-specified server: ${proto}//${host}`);
      } catch (e) {
        console.error('Invalid server address:', serverAddr, e);
        // 不正な形式でもフォールバックで続行
      }
    } else if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
      // サーバーアドレス未指定の場合は現在のページのホストに接続
      proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      host = window.location.host;
    } else {
      console.warn('File protocol detected. Falling back to localhost:8080');
    }

    return `${proto}//${host}/ws?room=${encodeURIComponent(this.roomId)}&id=${encodeURIComponent(this.clientId)}`;
  }

  /**
   * 接続を1本開きます。最初の接続と再接続の両方で使います。
   */
  open() {
    const wsUrl = this.buildUrl();
    console.log('Connecting to:', wsUrl);

    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    // マッチングをキャンセルした直後などは、閉じた古い接続の onclose が後から届く。
    // それを今の接続の切断として扱うと、メニューに戻った後で「切断されました」と
    // 読み上げたり、新しく始めた対戦を終了させたりしてしまうため、今の接続のイベントだけを扱う。
    const isCurrent = () => this.ws === ws;

    ws.onopen = () => {
      if (!isCurrent()) return;
      console.log('Connected to Game Server');
      // Pingによるレイテンシ測定を開始
      this.startPing();
    };

    ws.onmessage = (event) => {
      // 複数メッセージが改行区切りで送られてくる可能性があるため分割して処理
      const lines = event.data.split('\n');
      for (const line of lines) {
        if (!isCurrent()) return;
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (e) {
          console.error('Error parsing WS message:', e, line);
          continue;
        }

        // サーバからの内部的なPingレスポンスを処理
        if (msg.type === 'pong') {
          const sendTime = parseInt(msg.payload && msg.payload.sendTime, 10);
          if (Number.isFinite(sendTime)) this.latency = Date.now() - sendTime;
          continue;
        }

        if (msg.type === 'init' && !this.handleInit(msg)) return;

        // その他のゲームメッセージはコールバックへ
        try {
          this.onMessage(msg);
        } catch (e) {
          console.error('Error handling WS message:', e, line);
        }

        if (msg.type === 'init' && this.reconnecting) {
          this.finishReconnect();
        }
      }
    };

    ws.onclose = () => {
      if (!isCurrent()) return;
      console.log('Disconnected from Game Server');
      this.stopPing();
      this.ws = null;
      if (this.reconnecting) {
        // 再接続の試みが失敗した。時間が残っていれば、少し待ってもう一度試す。
        this.scheduleReconnectAttempt();
      } else if (this.sessionEstablished) {
        // 対戦中・待機中に予期せず切れた。自動で再接続を試みる。
        this.startReconnect();
      } else if (this.onDisconnect) {
        this.onDisconnect();
      }
    };

    ws.onerror = (err) => {
      if (!isCurrent()) return;
      console.error('WS Error:', err);
      // 選手として登録された後の切断は、続いて届く onclose で再接続を試みる。
      if (this.reconnecting || this.sessionEstablished) return;
      if (this.onError) this.onError(err);
    };
  }

  /**
   * init を受け取ったときの処理。続けてゲーム側に渡してよければ true を返します。
   */
  handleInit(msg) {
    const payload = msg.payload || {};
    if (this.reconnecting && payload.id !== this.clientId) {
      // 再接続待ちの時間が過ぎ、サーバーは新しい参加者として受け付けた。
      // 元の対戦には戻れないので、この接続は閉じて切断として扱う。
      console.warn('Reconnect was too late; the server started a new session.');
      this.giveUpReconnect();
      return false;
    }
    if (payload.id) this.clientId = payload.id;
    const seconds = Number(payload.reconnectSeconds);
    if (Number.isFinite(seconds) && seconds > 0) this.reconnectSeconds = seconds;
    this.sessionEstablished = true;
    return true;
  }

  startReconnect() {
    this.reconnecting = true;
    this.reconnectDeadline = Date.now() + this.reconnectSeconds * 1000;
    // 時間内に戻れなければあきらめる（つながらないまま待ち続ける接続も含めて打ち切る）
    this.reconnectGiveUpTimer = setTimeout(() => this.giveUpReconnect(), this.reconnectSeconds * 1000);
    if (this.onConnectionLost) this.onConnectionLost();
    this.open();
  }

  scheduleReconnectAttempt() {
    if (Date.now() + RECONNECT_RETRY_MS >= this.reconnectDeadline) {
      this.giveUpReconnect();
      return;
    }
    clearTimeout(this.reconnectRetryTimer);
    this.reconnectRetryTimer = setTimeout(() => {
      this.reconnectRetryTimer = null;
      if (this.reconnecting) this.open();
    }, RECONNECT_RETRY_MS);
  }

  finishReconnect() {
    this.clearReconnectTimers();
    this.reconnecting = false;
    console.log('Reconnected to Game Server');
    if (this.onReconnected) this.onReconnected();
  }

  giveUpReconnect() {
    if (!this.reconnecting) return;
    this.closeSocket();
    this.clearReconnectTimers();
    this.reconnecting = false;
    this.sessionEstablished = false;
    if (this.onDisconnect) this.onDisconnect({ reconnectFailed: true });
  }

  clearReconnectTimers() {
    if (this.reconnectRetryTimer) clearTimeout(this.reconnectRetryTimer);
    if (this.reconnectGiveUpTimer) clearTimeout(this.reconnectGiveUpTimer);
    this.reconnectRetryTimer = null;
    this.reconnectGiveUpTimer = null;
  }

  /**
   * サーバーにメッセージを送信します。
   * @param {string} type メッセージタイプ
   * @param {object} payload 送信するオブジェクト
   */
  send(type, payload = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const msg = {
        type: type,
        sender: this.clientId,
        payload: payload
      };
      this.ws.send(JSON.stringify(msg));
    }
  }

  /**
   * 自分の意思で接続を終えます（メニューに戻る・マッチングのキャンセル）。再接続はしません。
   */
  disconnect() {
    this.clearReconnectTimers();
    this.reconnecting = false;
    this.sessionEstablished = false;
    this.closeSocket();
  }

  closeSocket() {
    this.stopPing();
    const ws = this.ws;
    // 先に外しておくと、この接続の onclose は「今の接続」ではなくなり無視される
    this.ws = null;
    if (ws) {
      try {
        ws.close(CLOSE_NORMAL, 'leave');
      } catch (e) {
        console.warn('WebSocket close failed:', e);
      }
    }
  }

  startPing() {
    this.stopPing();
    this.pingInterval = setInterval(() => {
      this.send('ping', { sendTime: Date.now().toString() });
    }, 3000);
  }

  stopPing() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }
}
