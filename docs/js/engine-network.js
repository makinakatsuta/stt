import { STATE_MENU, STATE_WAITING_OPPONENT, STATE_SERVE_SELECT, STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON } from './constants.js?v=3.31.47';
import { sounds } from './sound-system.js?v=3.31.59';
import { narrator } from './speech-system.js?v=3.31.65';
import { PADDLE_MIN_X, PADDLE_MAX_X } from './engine-tuning.js?v=3.31.65';

// サーバーから届く英語のエラーを、表示・読み上げ用の日本語にする（\n は表示上の改行）。
const SERVER_ERROR_MESSAGES = {
  'Room is full': 'このルームはすでに満員です（2名まで）。\n別のルームIDを試してください。',
  'Server is busy': 'サーバーのルーム数が上限に達しています。\nしばらくしてから、もう一度お試しください。',
};

// 通信が切れて再接続を待っている間の状態。ボールは止め、入力も受け付けない。
// constants.js に足すと、古い constants.js がキャッシュされている環境で読み込みに失敗するため、ここで定義する。
const STATE_NETWORK_SUSPENDED = 'NETWORK_SUSPENDED';

// 合わせ直しで受け取る点数・ゲーム数として妥当な値か
const isCount = value => Number.isInteger(value) && value >= 0 && value <= 999;

// オンライン対戦：通信の切断・エラー表示・受信メッセージの処理
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。
export class NetworkMethods {
  handleNetworkDisconnect(info = {}) {
    // 改善②: onerror → onclose の二重発火によるダブル quitGame を防ぐ
    if (this.net.disconnectHandled) return;
    this.net.disconnectHandled = true;

    // プレイ中・待機中・再接続待ち・試合結果の表示中に切断された場合（メニューにいれば何もしない）
    if (this.state !== STATE_MENU) {
      const msg = info.reconnectFailed
        ? "サーバーに再接続できませんでした。\nメインメニューに戻ります。"
        : "サーバーから切断されました。\nメインメニューに戻ります。";
      narrator.speak(msg.replace('\n', ''), true);
      // 改善①③: 視覚的エラーメッセージとカウントダウンを表示（5秒）
      this.showNetworkError(msg, 5, () => this.quitGame());
    }
  }

  // ==========================================================================
  // 通信が切れたときの自動再接続と、試合の状態の合わせ直し
  // --------------------------------------------------------------------------
  // 切れている間に送ったメッセージは相手に届かないため、そのポイントは無効にしてボールを止める。
  // 戻ったら、得点を決めている Player1（ホスト）が点数・ゲーム数・サーブ権を送り（resync）、
  // 両者そろってサーブからやり直す。
  // ==========================================================================

  /**
   * 試合中であればプレーを止め、再接続を待つ状態にします。止めたら true を返します。
   */
  suspendOnlinePlay() {
    if (this.mode !== 'online') return false;
    if (this.onlineSuspended) return true;
    const inMatch = this.matchOver || (this.state !== STATE_MENU && this.state !== STATE_WAITING_OPPONENT);
    if (!inMatch) return false;
    this.onlineSuspended = true;
    // 試合結果の表示中は止めるものがない
    if (this.matchOver) return true;

    // 得点が決まった後の休み時間なら、その後の処理（サーブ権の交替・次のゲーム・試合終了）を
    // ホストが合わせ直すときに行うため取っておく。
    this.suspendedPointCallback = this.state === STATE_POINT_WON ? this.intervalSkipCallback : null;
    this.clearGameplayTasks();
    this.pendingSwingUntil = 0;
    this.ball.active = false;
    this.ball.vx = 0;
    this.ball.vy = 0;
    this.state = STATE_NETWORK_SUSPENDED;
    this.updateActionButton();
    sounds.stopRallyMusic();
    sounds.stopServeRollSound();
    sounds.updateBallSound(this.ball.x, this.ball.y, 0, 0);
    return true;
  }

  /** 自分の通信が切れ、自動で再接続を始めたとき。 */
  handleConnectionLost() {
    this.suspendOnlinePlay();
    narrator.speak('通信が切れました。再接続しています。', true);
  }

  /** 自分の再接続ができたとき（サーバーから同じIDで init が届いた後）。 */
  handleReconnected() {
    if (!this.onlineSuspended) {
      narrator.speak('再接続しました。', true);
      return;
    }
    if (this.isServerAndDecider()) {
      this.resyncAsHost();
    } else {
      // ホストからの合わせ直し（resync）を待つ
      narrator.speak('再接続しました。試合の状態を合わせています。', true);
    }
  }

  /**
   * ホスト（Player1）として、自分の点数・ゲーム数・サーブ権を相手に送り、サーブからやり直します。
   */
  resyncAsHost() {
    const pointCallback = this.suspendedPointCallback;
    this.suspendedPointCallback = null;
    this.onlineSuspended = false;
    if (!this.matchOver) {
      // 得点後の処理が残っていれば済ませる（サーブ権の交替・次のゲーム・試合終了）
      if (pointCallback) pointCallback();
      // 次のゲームまでの待ち時間などは飛ばし、相手と同時にサーブからやり直す
      if (!this.matchOver && this.state !== STATE_SERVE_SELECT) this.prepareServeSequence();
    }
    this.net.send('action', {
      actionType: 'resync',
      score1: this.scores.p1,
      score2: this.scores.p2,
      games1: this.gameScores.p1,
      games2: this.gameScores.p2,
      serverRole: this.serverRole,
      matchWinner: this.matchOver ? this.matchWinner : 0,
    });
    this.announceResumed();
  }

  /**
   * レシーバー側（Player2）として、ホストから届いた状態に合わせ、サーブからやり直します。
   */
  applyResync(payload) {
    if (this.isServerAndDecider()) return;
    const { score1, score2, games1, games2, serverRole, matchWinner } = payload;
    if (![score1, score2, games1, games2].every(isCount) ||
        ![1, 2].includes(serverRole) || ![0, 1, 2].includes(matchWinner)) {
      console.warn('Ignored invalid resync payload:', payload);
      return;
    }
    // 自分は切断に気づいていなかった（相手の接続が入れ替わっただけ）場合も、ここで止めてから合わせる
    this.suspendOnlinePlay();
    this.suspendedPointCallback = null;
    this.onlineSuspended = false;

    this.scores.p1 = score1;
    this.scores.p2 = score2;
    this.gameScores.p1 = games1;
    this.gameScores.p2 = games2;
    this.serverRole = serverRole;
    this.updateScoreboard();
    this.updateServerDisplay();

    if (matchWinner) {
      if (!this.matchOver) this.finishMatch(matchWinner);
    } else if (!this.matchOver) {
      this.prepareServeSequence();
    }
    this.announceResumed();
  }

  announceResumed() {
    // サーブの案内（割り込み）の後に続けて読み上げる
    narrator.speak(this.matchOver
      ? '接続が回復しました。'
      : `接続が回復しました。ゲームカウント ${this.gameScores.p1} 対 ${this.gameScores.p2}、スコア ${this.scores.p1} 対 ${this.scores.p2} から、サーブをやり直します。`, false);
  }

  handleNetworkError() {
    // 改善②: onerror → onclose の二重発火によるダブル quitGame を防ぐ
    if (this.net.disconnectHandled) return;
    this.net.disconnectHandled = true;

    const msg = "サーバーへの接続に失敗しました。\n・stt.exe が起動しているか確認してください。\n・スマホからアクセスする場合はPCと同じWi-Fiに接続してください。";
    narrator.speak("サーバーへの接続に失敗しました。実行ファイルが起動しているか確認してください。", true);
    // 改善①③: 視覚的エラーメッセージとカウントダウンを表示（5秒）
    this.showNetworkError(msg, 5, () => this.quitGame());
  }

  /**
   * 改善①: 待機画面にネットワークエラーメッセージとカウントダウンを視覚的に表示します。
   * @param {string} message 表示するエラーメッセージ (\n で改行)
   * @param {number} countdownSec カウントダウン秒数
   * @param {Function} onComplete カウントダウン終了後に呼ぶコールバック
   */
  showNetworkError(message, countdownSec, onComplete) {
    const box = document.getElementById('network-error-box');
    const msgEl = document.getElementById('network-error-message');
    const cntEl = document.getElementById('network-error-countdown');
    const spinner = document.getElementById('waiting-spinner');

    if (!box || !msgEl || !cntEl) {
      // HTML要素がない場合は即コールバック
      setTimeout(onComplete, countdownSec * 1000);
      return;
    }

    // 前のカウントダウンが動いていれば止める（2つ並行して動くと、表示が交互に変わり、
    // 終了処理も2回呼ばれてしまう）。
    this.stopNetworkErrorCountdown();

    // スピナーをエラー状態にする
    if (spinner) spinner.classList.add('spinner-error');

    // メッセージを表示
    // サーバー由来の文字列をHTMLとして解釈しない（XSS対策）。改行だけ<br>要素で表す。
    msgEl.textContent = '';
    String(message).split('\n').forEach((line, index) => {
      if (index > 0) msgEl.appendChild(document.createElement('br'));
      msgEl.appendChild(document.createTextNode(line));
    });
    box.classList.remove('hidden');

    // カウントダウン
    let remaining = countdownSec;
    cntEl.textContent = `${remaining} 秒後にメニューに戻ります...`;

    // 利用者がキャンセルしてメニューに戻ったときに止められるよう、タイマーを保存しておく。
    // 止め忘れると、数秒後に別の対戦やCPU戦の最中に quitGame() が呼ばれてしまう。
    const tick = setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        this.stopNetworkErrorCountdown();
        cntEl.textContent = 'メニューに戻ります...';
        onComplete();
      } else {
        cntEl.textContent = `${remaining} 秒後にメニューに戻ります...`;
      }
    }, 1000);
    this.networkErrorTimer = tick;
  }

  stopNetworkErrorCountdown() {
    if (this.networkErrorTimer) {
      clearInterval(this.networkErrorTimer);
      this.networkErrorTimer = null;
    }
  }

  /**
   * 通信イベントの後に少し間をおいて行う処理（試合開始・終了）を予約します。
   * clearNetworkError()（quitGame() からも呼ばれる）で取り消せるよう、タイマーを保存しておく。
   * scheduleGameplayTask() はサーブ準備のたびに消されるため、ここでは使わない。
   */
  scheduleNetworkFollowUp(callback, delay) {
    this.cancelNetworkFollowUp();
    this.networkFollowUpTimer = setTimeout(() => {
      this.networkFollowUpTimer = null;
      callback();
    }, delay);
  }

  cancelNetworkFollowUp() {
    if (this.networkFollowUpTimer) {
      clearTimeout(this.networkFollowUpTimer);
      this.networkFollowUpTimer = null;
    }
  }

  /**
   * 改善①: エラーボックスをリセット・非表示にし、動いているカウントダウンと予約を止めます。
   */
  clearNetworkError() {
    this.stopNetworkErrorCountdown();
    this.cancelNetworkFollowUp();
    const box = document.getElementById('network-error-box');
    const spinner = document.getElementById('waiting-spinner');
    if (box) box.classList.add('hidden');
    if (spinner) spinner.classList.remove('spinner-error');
  }

  // ==========================================================================
  // 6. オンライン通信メッセージ処理
  // ==========================================================================
  handleNetworkMessage(msg) {
    switch (msg.type) {
      case 'init':
        // 役割の確定 (1: 手前 / 2: 奥)
        this.role = msg.payload.role;
        // サーバーが割り当てたIDを保存（再接続時にサーバー側と照合するために使用）
        if (msg.payload.id) {
          this.net.clientId = msg.payload.id;
        }
        console.log(`Your assigned role is Player ${this.role}`);
        break;

      case 'opponent_joined':
        // 対戦相手が揃った
        narrator.speak("対戦相手が接続しました。まもなく試合を開始します。");
        // 取り消せる予約にする（待機中にキャンセルした後で試合が始まらないように）
        this.scheduleNetworkFollowUp(() => {
          this.startNewMatch();
        }, 2000);
        break;

      case 'opponent_disconnected': {
        // 相手の通信が切れ、サーバーが再接続を待っている。待っている間も無音にならないよう知らせる。
        // 試合中ならプレーを止める（相手には自分の打球や得点が届かないため）。
        this.suspendOnlinePlay();
        const seconds = Number(msg.payload && msg.payload.countdown);
        narrator.speak(Number.isFinite(seconds) && seconds > 0
          ? `対戦相手の接続が切れました。${Math.ceil(seconds)}秒間、再接続を待ちます。`
          : '対戦相手の接続が切れました。再接続を待ちます。', true);
        break;
      }

      case 'opponent_reconnected':
        // 相手が戻った。自分が切断に気づいていなかった場合（相手の接続が入れ替わっただけ）も、
        // 途中のメッセージが失われているかもしれないので、試合中なら止めて合わせ直す。
        if (this.suspendOnlinePlay() && this.isServerAndDecider()) {
          this.resyncAsHost();
        } else {
          narrator.speak('対戦相手が再接続しました。', true);
        }
        break;

      case 'opponent_left':
        // 対戦相手が切断
        narrator.speak("対戦相手が切断されました。ゲームを終了します。");
        this.scheduleNetworkFollowUp(() => {
          this.quitGame();
        }, 3000);
        break;

      case 'action':
        this.handleOpponentAction(msg.payload);
        break;

      case 'error': {
        // サーバーからのエラー（ルーム満員など）をカウントダウン付きで表示
        // サーバーはこの後すぐ接続を閉じる。その切断で「サーバーから切断されました」が
        // 重ねて表示・読み上げされ、このエラーの説明が途中で消えないよう、切断処理は済んだ扱いにする。
        this.net.disconnectHandled = true;
        const errMsg = (msg.payload && msg.payload.message) ? msg.payload.message : 'サーバーエラーが発生しました。';
        const localizedMsg = SERVER_ERROR_MESSAGES[errMsg] || errMsg;
        narrator.speak(localizedMsg.replace(/\n/g, ''), true);
        this.showNetworkError(localizedMsg, 5, () => this.quitGame());
        break;
      }
    }
  }

  /**
   * 相手から届いたゲーム内の動的アクションを反映します。
   */
  handleOpponentAction(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.actionType === 'resync') {
      this.applyResync(payload);
      return;
    }
    // 再接続を待っている間は、相手のラケット位置以外を反映しない。
    // 切断前に送られた得点や打球が遅れて届いても、合わせ直し（resync）の前に試合を進めないため。
    if (this.onlineSuspended && payload.actionType !== 'paddle') return;
    if (payload.actionType === 'serve_selected') {
      if (this.mode === 'online' && this.state === STATE_SERVE_SELECT &&
          this.isMyTurnToReceive() && [1, 2, 3].includes(payload.serveType)) {
        this.selectedServeType = payload.serveType;
        this.beginServicePlay();
      }
      return;
    }
    if (payload.actionType === 'voice_call' &&
        (payload.call === 'ikimasu' ? this.state !== STATE_PRE_SERVE_READY :
          payload.call === 'hai' ? this.state !== STATE_PRE_SERVE_HEARD : true)) return;
    if (payload.actionType === 'serve' && this.state !== STATE_SERVE_WAITING) return;
    if (['voice_call', 'serve'].includes(payload.actionType) &&
        [STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING].includes(this.state)) {
      this.checkTimeouts();
      if (this.state === STATE_POINT_WON) return;
    }
    if (payload.actionType === 'paddle') {
      // 相手のラケット位置同期
      // 相手の画面から送られてくるラケット位置をそのままセット
      // (対戦相手のX座標は、画面上部なので反転せずにそのまま同期できます。Xの向きは共通)
      if (this.role === 1) {
        this.p2.x = Math.max(PADDLE_MIN_X, Math.min(PADDLE_MAX_X, payload.x));
      } else {
        this.p1.x = Math.max(PADDLE_MIN_X, Math.min(PADDLE_MAX_X, payload.x));
      }
    }
    else if (payload.actionType === 'voice_call') {
      // 相手の発声イベント同期
      if (payload.call === 'ikimasu') {
        this.state = STATE_PRE_SERVE_HEARD;
        this.updateActionButton();
        this.stateStartTime = Date.now();

        // 自分がレシーバーの場合、発声を再生
        const voiceOwner = this.serverRole === 1 ? "Player 1" : "Player 2";
        narrator.speak("いきます", false);

        if (this.isMyTurnToReceive()) {
          // 音声のみで案円（画面テキストは非表示中）
          // narrator.speak("画面をタップまたはスペースキーで「はい」と返答してください。", false);
        }
      }
      else if (payload.call === 'hai') {
        this.state = STATE_SERVE_WAITING;
        this.updateActionButton();
        this.stateStartTime = Date.now();
        narrator.speak("はい", false);

        if (this.isMyTurnToServe()) {
          // 音声のみで案円（画面テキストは非表示中）
          // narrator.speak("画面をタップまたはスペースキーそサーブを打ってください。", false);
        }
      }
    }
    else if (payload.actionType === 'serve') {
      // 相手のサーブ実行
      this.ball.x = payload.x;
      this.ball.y = payload.y;
      this.ball.vx = payload.vx;
      this.ball.vy = payload.vy;
      this.ball.active = true;
      this.state = STATE_RALLY;
      this.updateActionButton();
      // 音声のみでラリー開始を案円（画面テキストは非表示中）
      // ビープ音によるボール接近通知が開始される
      // 音波エフェクト（サーブ位置）
      this.addRipple(this.ball.x, this.ball.y, 'serve');
      sounds.playHitSound(this.ball.x, this.ball.y);
      sounds.playServeSound(this.ball.x, this.difficulty, this.ball.y, false, this.selectedServeType);
    }
    else if (payload.actionType === 'ball_hit') {
      // 得点確定後に遅れて届いた打球通知でラリー音や球を再開しない。
      if (this.state !== STATE_RALLY) return;
      // 保留中の得点判定があればキャンセル
      if (this.pendingScoreTimeout) {
        this.cancelGameplayTask(this.pendingScoreTimeout);
        this.pendingScoreTimeout = null;
      }

      // 相手の打球同期
      this.ball.x = payload.x;
      this.ball.y = payload.y;
      this.ball.vx = payload.vx;
      this.ball.vy = payload.vy;

      // 衝突音と波紋
      sounds.playHitSound(this.ball.x);
      sounds.playServeRollSound(this.ball.x, this.ball.y);
      sounds.startRallyMusic();
      if (this.ball.vy < 0) {
        this.addRipple(this.ball.x, this.ball.y, 'hit_p1');
      } else {
        this.addRipple(this.ball.x, this.ball.y, 'hit');
      }
    }
    else if (payload.actionType === 'point') {
      // 得点の決定
      this.scores.p1 = payload.score1;
      this.scores.p2 = payload.score2;
      this.updateScoreboard();

      this.awardPointTo(payload.winner, payload.reason);
    }
    else if (payload.actionType === 'rematch_offer') {
      // Feature #13: 再戦の申し込みを受信
      narrator.speak("対戦相手が再戦を希望しています。もう一度プレイボタンを押すと再戦が開始します。", true);
      const btnPlayAgain = document.getElementById('btn-play-again');
      if (btnPlayAgain) {
        btnPlayAgain.textContent = "再戦を受ける";
      }
    }
    else if (payload.actionType === 'rematch_accept') {
      // Feature #13: 再戦の同意を受信
      const instr = document.getElementById('play-instructions');
      if (instr) {
        instr.classList.add('hidden');
        instr.innerHTML = '左右矢印キーでラケット移動。自分のサービスは「プレー」前に1～3キーまたはサーブ1～3ボタンで種類を選択。選択後はSpaceキーまたはゲーム画面のタップでアクション。Sキーで得点を確認。';
      }
      this.startNewMatch();
    }
  }
}
