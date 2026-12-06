import { CANVAS_WIDTH, PADDLE_WIDTH, BALL_RADIUS, Y_DEFENSE_P1, Y_DEFENSE_P2, STATE_SERVE_SELECT, STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON } from './constants.js?v=3.31.47';
import { sounds } from './sound-system.js?v=3.31.71';
import { narrator } from './speech-system.js?v=3.31.71';
import { readSetting, writeSetting } from './settings-storage.js?v=3.31.47';
import { NORMAL_SERVE_SPEED_FACTOR, NORMAL_FAST_SERVE_CHANCE, NORMAL_FAST_SERVE_VY_MIN, NORMAL_FAST_SERVE_VY_MAX, HARD_FAST_SERVE_CHANCE, EASY_SERVE_VY_MIN, EASY_SERVE_VY_MAX, EASY_SERVE_VX_MIN, EASY_SERVE_VX_MAX, EASY_SERVE_SPEED_FACTOR, playerServeTargetX } from './engine-tuning.js?v=3.31.71';

// 試合の進行：開始・得点表示・サーブの選択と手順・返球入力・得点・試合終了
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。

// 選手の応答時間（10秒・5秒）の起点を、案内が実際に流れ始めた時点へ後ろにずらせる上限。
const RESPONSE_WINDOW_MAX_DELAY_MS = 1500;

// CPU対戦の難易度（保存値・ボタンのID）と、画面・読み上げで使う名前。
const CPU_DIFFICULTIES = ['easy', 'normal', 'hard'];
const DIFFICULTY_LABELS = { easy: '簡単', normal: '普通', hard: '難しい' };
const DIFFICULTY_BUTTONS = {
  easy: { icon: '🐣', title: '簡単 (Easy)' },
  normal: { icon: '⚔️', title: '普通 (Normal)' },
  hard: { icon: '🔥', title: '難しい (Hard)' }
};

// プレイ画面の操作説明。試合結果の表示から元に戻すときに使う（index.html の初期表示と同じ文）。
const PLAY_INSTRUCTIONS_TEXT = '左右矢印キーでラケット移動。自分のサービスは「プレー」前に1～3キーまたはサーブ1～3ボタンで種類を選択。選択後はSpaceキーまたはゲーム画面のタップでアクション。Sキーで得点を確認。';

export class RulesMethods {
  /**
   * 案内を出し、その案内から始まる応答時間（「プレー」から10秒、「いきます」「はい」から5秒）の計測を始めます。
   * CPU対戦では、前の案内の読み上げ待ちで持ち時間が減らないよう、案内が実際に流れ始めた時点を起点にします
   * （内蔵音声は発声の開始、スクリーンリーダー方式は通知の書き込み）。後ろへずらすのは最大1.5秒で、縮めることはありません。
   * オンライン対戦は相手と計測をそろえるため、従来どおり案内を出した時点から数えます。
   */
  speakAndStartResponseWindow(text, isReferee) {
    this.stateStartTime = Date.now();
    const token = this.responseWindowToken = (this.responseWindowToken || 0) + 1;
    const onStart = this.mode !== 'cpu' ? null : () => {
      if (token !== this.responseWindowToken || this.isGameplayPaused) return;
      const limit = this.stateStartTime + RESPONSE_WINDOW_MAX_DELAY_MS;
      this.stateStartTime = Math.max(this.stateStartTime, Math.min(Date.now(), limit));
    };
    narrator.speak(text, isReferee, false, onStart);
  }

  // ==========================================================================
  // 7. ゲームプレイ制御 (ロジック・ステート)
  // ==========================================================================

  /**
   * 新しいマッチ(3ゲーム・2ゲーム先取)を開始します。
   */
  startNewMatch() {
    this.clearGameplayTasks();
    // Feature #17: 難易度を復元
    if (this.mode === 'cpu' && !this.difficulty) {
      this.difficulty = readSetting('stt_last_difficulty') || 'normal';
    }
    try {
      sounds.startGymAmbience();
    } catch (e) {
      console.warn('Gym ambience skipped:', e);
    }

    this.scores.p1 = 0;
    this.scores.p2 = 0;
    this.gameScores.p1 = 0;
    this.gameScores.p2 = 0;
    this.gameStartTime = Date.now();
    this.expediteRuleActive = false;
    this.rallyReturnCount = 0;
    // STT準拠: Easyを含む全難易度で、2ポイントごとにサーブ権を交替する。
    this.serverRole = 1;
    this.matchOver = false;
    this.matchWinner = 0;
    this.setPlayButtonsHidden(false);
    this.onlineSuspended = false;
    this.suspendedPointCallback = null;

    // UIの切り替え
    this.changeScreen('play');

    // 体移動操作（DeviceMotion）の調整ボタン表示制御
    if (this.isMobile && this.useTilt) {
      const btnCalibrate = document.getElementById('btn-calibrate-tilt');
      if (btnCalibrate) btnCalibrate.classList.remove('hidden');
    } else {
      const btnCalibrate = document.getElementById('btn-calibrate-tilt');
      if (btnCalibrate) btnCalibrate.classList.add('hidden');
    }

    this.updateScoreboard();

    // プレイヤーの名前設定
    if (this.mode === 'online') {
      if (this.role === 1) {
        document.getElementById('name-p1').textContent = "自分 (P1)";
        document.getElementById('name-p2').textContent = "対戦相手 (P2)";
      } else {
        document.getElementById('name-p1').textContent = "対戦相手 (P1)";
        document.getElementById('name-p2').textContent = "自分 (P2)";
      }
    } else {
      const diffJp = this.difficultyLabel(this.difficulty);

      document.getElementById('name-p1').textContent = "プレイヤー";
      document.getElementById('name-p2').textContent = `CPU (${diffJp})`;

      // ゲーム開始時に音声でアナウンス
      // 練習用の設定がオンのときは、試合の開始時に一度だけ伝える。
      const practiceNote = this.noServeTimeLimit ? 'サービスの時間制限なしの練習です。' : '';
      narrator.speak(`難易度、${diffJp}、で、CPU対戦を開始します。${practiceNote}`, true);
    }

    // ループとタイマーの開始
    this.startLoop();

    // 最初のサーブ準備へ
    this.prepareServeSequence();
  }

  /**
   * スコアボードのビジュアル表示を更新します。
   */
  updateScoreboard() {
    document.getElementById('score-p1').textContent = this.scores.p1;
    document.getElementById('score-p2').textContent = this.scores.p2;

    const g1 = document.getElementById('game-p1');
    const g2 = document.getElementById('game-p2');
    if (g1) g1.textContent = `ゲーム獲得: ${this.gameScores.p1}`;
    if (g2) g2.textContent = `ゲーム獲得: ${this.gameScores.p2}`;
  }

  /**
   * 自分がサーブする番かどうかを判定します。
   */
  isMyTurnToServe() {
    if (this.mode === 'cpu') return this.serverRole === 1;
    return this.serverRole === this.role;
  }

  getServerName() {
    return this.isMyTurnToServe() ? 'あなた' : this.mode === 'cpu' ? 'CPU' : '対戦相手';
  }

  /**
   * 現在の得点・ゲームカウント・サーブ権を、自分から見た順で1文にまとめます。
   * 得点の案内を聞き逃したときに、Sキーや中断メニューで確認するために使います。
   */
  getScoreSummary() {
    const mine = this.mode === 'online' && this.role === 2 ? 'p2' : 'p1';
    const theirs = mine === 'p1' ? 'p2' : 'p1';
    const opponent = this.mode === 'online' ? '相手' : 'CPU';
    const games = `ゲームカウント、あなた ${this.gameScores[mine]}、${opponent} ${this.gameScores[theirs]}。`;
    if (this.matchOver) return `試合終了。${games}`;
    return `得点、あなた ${this.scores[mine]}、${opponent} ${this.scores[theirs]}。${games}サーブは${this.getServerName()}です。`;
  }

  updateServerDisplay() {
    const display = document.getElementById('current-server');
    if (display) display.textContent = `現在のサーブ：${this.getServerName()}`;
  }

  updateActionButton() {
    this.updateServeSelectionUI();
  }

  difficultyLabel(difficulty) {
    return DIFFICULTY_LABELS[difficulty] || DIFFICULTY_LABELS.normal;
  }

  /**
   * 前回選んだCPU対戦の難易度を返します。保存がない・不正な値のときは null。
   */
  getLastDifficulty() {
    const saved = readSetting('stt_last_difficulty');
    return CPU_DIFFICULTIES.includes(saved) ? saved : null;
  }

  /**
   * 難易度選択画面で、前回選んだ難易度のボタンにだけ「前回選んだ難易度」を表示します。
   */
  updateLastDifficultyBadges(lastDifficulty) {
    for (const difficulty of CPU_DIFFICULTIES) {
      const badge = document.getElementById(`last-difficulty-${difficulty}`);
      if (badge) badge.hidden = difficulty !== lastDifficulty;
    }
  }

  /**
   * 試合結果の表示を消し、プレイ画面の操作説明を元の文に戻します。
   */
  restorePlayInstructions() {
    const instrEl = document.getElementById('play-instructions');
    if (instrEl) instrEl.textContent = PLAY_INSTRUCTIONS_TEXT;
  }

  /**
   * プレイ中だけ使う「得点」「中断メニュー」ボタンを表示・非表示にします。
   * 試合終了後は隠し、結果画面のボタンだけを操作対象にします。
   */
  setPlayButtonsHidden(hidden) {
    for (const id of ['btn-score', 'btn-quit-game']) {
      const button = document.getElementById(id);
      if (button) button.hidden = hidden;
    }
  }

  setGameplayChromeHidden(hidden) {
    for (const id of ['game-header', 'game-footer']) {
      const element = document.getElementById(id);
      if (!element) continue;
      if (hidden) {
        element.setAttribute('aria-hidden', 'true');
        element.setAttribute('inert', '');
      } else {
        element.removeAttribute('aria-hidden');
        element.removeAttribute('inert');
      }
    }
  }

  /**
   * PC（主な入力がマウスやタッチパッド）では、プレイ操作の領域へフォーカスを移します。
   * role="application" の中にフォーカスがあると NVDA などが自動でフォーカスモードになり、
   * 矢印キー・Space・Sキーがそのままゲームに届きます。
   * タッチ端末（VoiceOver・TalkBack）では v3.31.44 の方針どおりフォーカスを動かさず、
   * 直前の操作部品のフォーカスを外すだけにします。
   */
  releaseFocusToGame() {
    const area = document.getElementById('game-input-area');
    const isDesktopPointer = typeof globalThis.matchMedia === 'function'
      && globalThis.matchMedia('(hover: hover) and (pointer: fine)').matches;
    if (isDesktopPointer && area) {
      if (document.activeElement !== area) area.focus({ preventScroll: true });
    } else {
      document.activeElement?.blur?.();
    }
  }

  /**
   * 自分がレシーブする番かどうかを判定します。
   */
  isMyTurnToReceive() {
    return !this.isMyTurnToServe();
  }

  setupServeSelection() {
    for (const type of [1, 2, 3]) {
      const button = document.getElementById(`btn-serve-${type}`);
      if (button) button.addEventListener('click', event => {
        event.stopPropagation();
        this.selectServeType(type, true);
      });
    }
  }

  updateServeSelectionUI() {
    const visible = this.state === STATE_SERVE_SELECT && this.isMyTurnToServe();
    const group = document.getElementById('serve-selection');
    for (const type of [1, 2, 3]) {
      const button = document.getElementById(`btn-serve-${type}`);
      if (button) {
        button.disabled = !visible;
      }
    }
    if (group) {
      // Release only a disappearing selection control before the announcement.
      if (!visible && [1, 2, 3].some(n => document.activeElement ===
          document.getElementById(`btn-serve-${n}`))) this.releaseFocusToGame();
      group.hidden = !visible;
    }
  }

  handleServeSelectionKey(event) {
    const match = /^(?:Digit|Numpad)([123])$/.exec(event.code || '') || /^([123])$/.exec(event.key || '');
    if (!match || this.state !== STATE_SERVE_SELECT || !this.isMyTurnToServe()) return false;
    if (event.target?.closest?.('input, select, textarea')) return false;
    event.preventDefault();
    if (!event.repeat) this.selectServeType(Number(match[1]));
    return true;
  }

  selectServeType(type, fromButton = false) {
    if (this.isGameplayPaused || this.state !== STATE_SERVE_SELECT ||
        !this.isMyTurnToServe() || ![1, 2, 3].includes(type)) return false;
    this.selectedServeType = type;
    if (this.mode === 'online') this.net.send('action', { actionType: 'serve_selected', serveType: type });
    this.beginServicePlay(`サーブ${type}。`);
    return true;
  }

  // Only the first CPU receive uses these probabilities; rallies retain their tuning.
  preparePlayerServe(baseVy) {
    this.ball.playerServePending = this.mode === 'cpu';
    this.ball.isPowerServe = false;
    this.ball.serveReturnChance = null;
    if (this.mode !== 'cpu') return baseVy;
    const type = this.selectedServeType;
    this.ball.isPowerServe = Math.random() < [0.10, 0.20, 0.30][type - 1];
    const speed = baseVy * (this.ball.isPowerServe ? 1.08 : 1);
    const difficultyBonus = { easy: 0, normal: 0.035, hard: 0.07 }[this.difficulty];
    const missChance = [0.035, 0.08, 0.13][type - 1] + difficultyBonus +
      (this.ball.isPowerServe ? 0.08 : 0) + Math.min(0.025, Math.max(0, speed - 4) * 0.004);
    this.ball.serveReturnChance = 1 - Math.min(0.30, missChance);
    return speed;
  }

  /**
   * サーブ開始シーケンスを初期化します。
   * プレイ中は画面からルール説明テキストを非表示にし、
   * 画面全体タップでのアクション集中モードを有効にします。
   */
  prepareServeSequence() {
    this.setGameplayChromeHidden(true);
    this.clearGameplayTasks();
    this.ball.hardCpuAttempted = false;
    this.ball.normalPlanReady = false;
    this.ball.normalCpuAttempted = false;
    this.normalReturnCount = 0;
    this.ball.easyReturnCount = 0;
    this.ball.easyCpuAttempted = false;
    sounds.stopRallyMusic();
    this.selectedServeType = null;
    this.ball.playerServePending = false;
    this.ball.isPowerServe = false;
    this.ball.serveReturnChance = null;
    this.stateStartTime = 0;
    this.state = this.isMyTurnToServe() || this.mode === 'online' ? STATE_SERVE_SELECT : STATE_PRE_SERVE_READY;
    this.updateActionButton();
    this.ball.active = false;
    this.ballTrail = [];
    this.pendingSwingUntil = 0;
    this.rallyReturnCount = 0;

    // プレイ集中モード: play-instructions テキストボックスを非表示にする
    // (スクリーンリーダーの sr-announcer 経由で音声で案内するため画面テキストは不要)
    const instrEl = document.getElementById('play-instructions');
    if (instrEl) {
      instrEl.setAttribute('aria-hidden', 'true');
      instrEl.classList.add('hidden');
    }


    // サービスエリアにボールを静止させ、打球まで位置を固定する。
    if (this.serverRole === 1) {
      // Start with the paddle's center aligned to the court's center.
      this.p1.x = (CANVAS_WIDTH - PADDLE_WIDTH) / 2;
      this.ball.x = this.p1.x + PADDLE_WIDTH / 2;
      this.ball.y = Y_DEFENSE_P1 - BALL_RADIUS;
    } else {
      this.p2.x = (CANVAS_WIDTH - PADDLE_WIDTH) / 2;
      this.ball.x = this.p2.x + PADDLE_WIDTH / 2;
      this.ball.y = Y_DEFENSE_P2 + BALL_RADIUS;
    }
    this.ball.vx = 0;
    this.ball.vy = 0;

    this.updateServerDisplay();
    if (this.state === STATE_SERVE_SELECT) {
      narrator.speak(this.isMyTurnToServe() ? 'サーブを選択してください。' : '対戦相手がサーブを選択しています。', true);
      return;
    }
    this.beginServicePlay();
  }

  beginServicePlay(selection = '') {
    if ((this.isMyTurnToServe() || this.mode === 'online') && this.selectedServeType == null) return;
    this.state = STATE_PRE_SERVE_READY;
    this.updateServeSelectionUI();
    this.updateActionButton();
    // 連続した speak() によるキャンセルを避け、サーブ権も一度に案内する。
    // 主審の「プレー」宣告を10秒計測の起点にする。
    this.speakAndStartResponseWindow(`${selection}プレー。${this.getServerName()}のサーブです。`, true);

    if (this.isMyTurnToServe()) {
      // 操作説明はヘルプで案内し、プレイ中は短いコールだけにする。
    } else {
      // CPU対戦かつCPUがサーバーの場合、一定時間後にCPUが自動で「いきます」と発声
      if (this.mode === 'cpu' && this.serverRole === 2) {
        this.scheduleGameplayTask(() => {
          this.checkTimeouts();
          if (this.state === STATE_PRE_SERVE_READY) {
            this.state = STATE_PRE_SERVE_HEARD;
            this.updateActionButton();
            // CPUの「いきます」から、選手が「はい」と答える5秒を数える。
            this.speakAndStartResponseWindow("いきます", false);
          }
        }, 1200 + Math.random() * 800); // 1.2〜2.0秒後に発声
      }
    }
  }

  /**
   * スペースキー（アクションキー）が押されたときのイベント処理。
   * STT特有の「いきます」「はい」「サーブ打球」などのシークエンスを進めます。
   */
  handleActionInput() {
    // フレーム更新前の入力でも制限時間超過を見逃さない。
    const serviceStates = [STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING];
    if (serviceStates.includes(this.state)) {
      this.checkTimeouts();
      if (!serviceStates.includes(this.state)) return;
    }
    // Feature #4: インターバルスキップ - STATE_POINT_WON中にアクションでインターバルをスキップ
    if (this.state === STATE_POINT_WON && this.intervalSkipCallback) {
      this.cancelGameplayTask(this.currentIntervalTimer);
      this.intervalSkipCallback();
      this.intervalSkipCallback = null;
      return;
    }

    // オンライン対戦時、自分のターン以外の誤入力を防ぐ

    if (this.state === STATE_PRE_SERVE_READY) {
      // 1. サーバー側の「いきます」発声
      if (this.isMyTurnToServe()) {
        this.state = STATE_PRE_SERVE_HEARD;
        this.updateActionButton();
        this.stateStartTime = Date.now();

        narrator.speak("いきます", false);

        if (this.mode === 'online') {
          // 相手に通知
          this.net.send('action', { actionType: 'voice_call', call: 'ikimasu' });
        } else {
          // CPU戦の場合、一定時間後にCPUが「はい」と答える
          this.scheduleGameplayTask(() => {
            this.checkTimeouts();
            if (this.state === STATE_PRE_SERVE_HEARD) {
              this.state = STATE_SERVE_WAITING;
              this.updateActionButton();
              // CPUの「はい」から、選手がサーブを打つ5秒を数える。
              this.speakAndStartResponseWindow("はい", false);
            }
          }, 1000 + Math.random() * 800);
        }
      }
    }
    else if (this.state === STATE_PRE_SERVE_HEARD) {
      // 2. レシーバー側の「はい」返答
      if (this.isMyTurnToReceive()) {
        this.state = STATE_SERVE_WAITING;
        this.updateActionButton();
        this.stateStartTime = Date.now();

        narrator.speak("はい", false);

        if (this.mode === 'online') {
          // 相手に通知
          this.net.send('action', { actionType: 'voice_call', call: 'hai' });
        } else {
          // CPU戦かつCPUがサーバー（自分がレシーバー）の場合、一定時間後にCPUが自動でサーブを打つ
          if (this.serverRole === 2) {
            const cpuDelay = 1200 + Math.random() * 800;

            this.scheduleGameplayTask(() => {
              this.checkTimeouts();
              if (this.state === STATE_SERVE_WAITING) {
                this.state = STATE_RALLY;
                this.updateActionButton();
                this.stateStartTime = Date.now();
                this.ball.active = true;

                // 難易度に応じてサーブの速度や角度を調整
                if (this.difficulty === 'easy') {
                  // 初級: 打ち返しやすい安定した低速サーブ (中央付近へ)
                  this.ball.vx = (Math.random() < 0.5 ? -1 : 1) *
                    (EASY_SERVE_VX_MIN + Math.random() * (EASY_SERVE_VX_MAX - EASY_SERVE_VX_MIN)) *
                    EASY_SERVE_SPEED_FACTOR;
                  this.ball.vy = EASY_SERVE_VY_MIN +
                    Math.random() * (EASY_SERVE_VY_MAX - EASY_SERVE_VY_MIN);
                  this.ball.vy *= EASY_SERVE_SPEED_FACTOR;
                } else if (this.difficulty === 'normal') {
                  // ノーマル: スローサーブ、通常速度サーブ、高速サーブをランダムに打ち分け
                  const speedCategory = Math.random();
                  let baseVy;
                  if (speedCategory < 0.20) {
                    // スローサーブ (ふわりと緩い球)
                    baseVy = 3.42 + Math.random() * 0.45; // 3.42〜3.87
                  } else if (speedCategory < 0.90) {
                    // 通常速度サーブ
                    baseVy = 4.68 + Math.random() * 0.72; // 4.68〜5.4
                  } else {
                    // 高速サーブ (鋭く速い球)
                    baseVy = 6.2 + Math.random() * 0.8;
                  }
                  baseVy = Math.min(6.5, baseVy);

                  const serveAngle = Math.random();
                  let cpuServeVx;
                  if (serveAngle < 0.4) {
                    cpuServeVx = (Math.random() * 0.8 - 0.4); // 直球
                  } else if (serveAngle < 0.7) {
                    cpuServeVx = -(0.8 + Math.random() * 1.2); // 左流し
                  } else {
                    cpuServeVx = (0.8 + Math.random() * 1.2);  // 右流し
                  }
                  this.ball.vx = cpuServeVx;
                  this.ball.vy = baseVy;
                } else {
                  // Hard: straight 50%, left/right 25%; slow/standard/fast 15/60/25%.
                  const speedCategory = Math.random();
                  let baseVy;
                  if (speedCategory < 0.15) {
                    baseVy = 4.2 + Math.random() * 0.8;
                  } else if (speedCategory < 1 - HARD_FAST_SERVE_CHANCE) {
                    baseVy = 5.8 + Math.random() * 1.0;
                  } else {
                    baseVy = 7.0 + Math.random() * 0.8;
                  }
                  const serveAngle = Math.random();
                  let cpuServeVx;
                  if (serveAngle < 0.5) {
                    cpuServeVx = Math.random() * 0.8 - 0.4;
                  } else if (serveAngle < 0.75) {
                    cpuServeVx = -(1.0 + Math.random() * 1.0);
                  } else {
                    cpuServeVx = (1.0 + Math.random() * 1.0);
                  }
                  this.ball.vx = cpuServeVx;
                  this.ball.vy = baseVy;
                }

                sounds.playCpuHitSound(this.ball.x, this.ball.y);
                sounds.playServeSound(this.ball.x, this.difficulty, this.ball.y, true);
                this.addRipple(this.ball.x, this.ball.y, 'serve');
              }
            }, cpuDelay);
          }
        }
      }
    }
    else if (this.state === STATE_SERVE_WAITING) {
      // 3. サーバーによるサーブ実行
      if (this.isMyTurnToServe()) {
        if (this.selectedServeType == null) return;
        // Hold duration does not affect serve speed.
        let baseVy = 4.05;
        if (this.difficulty === 'normal') {
          baseVy *= NORMAL_SERVE_SPEED_FACTOR;
          if (Math.random() < NORMAL_FAST_SERVE_CHANCE) {
            baseVy = NORMAL_FAST_SERVE_VY_MIN + Math.random() *
              (NORMAL_FAST_SERVE_VY_MAX - NORMAL_FAST_SERVE_VY_MIN);
          }
        }
        if (this.difficulty === 'easy') {
          // Easy serves stay forgiving, but no longer make the rally drag.
          baseVy = EASY_SERVE_VY_MIN +
            Math.random() * (EASY_SERVE_VY_MAX - EASY_SERVE_VY_MIN);
          baseVy *= EASY_SERVE_SPEED_FACTOR;
        }
        if (this.difficulty === 'hard') {
          // プレイヤーも遅球15%、中速50%、高速35%。
          const hardSpeedCategory = Math.random();
          if (hardSpeedCategory < 0.15) {
            baseVy = 4.2 + Math.random() * 0.8;
          } else if (hardSpeedCategory < 0.65) {
            baseVy = 5.8 + Math.random() * 1.0;
          } else {
            baseVy = 8.5 + Math.random() * 1.5;
          }
        }

        baseVy = this.preparePlayerServe(baseVy);
        this.state = STATE_RALLY;
        this.updateActionButton();
        this.ball.active = true;

        // Preserve the old diagonal area's direction, chosen by the server's
        // paddle (the waiting ball stays fixed even when that paddle moves).
        const serverPaddle = this.serverRole === 1 ? this.p1 : this.p2;
        const targetX = playerServeTargetX(this.selectedServeType,
          serverPaddle.x + PADDLE_WIDTH / 2);
        const defenseY = this.serverRole === 1 ? Y_DEFENSE_P2 : Y_DEFENSE_P1;
        this.ball.vy = this.serverRole === 1 ? -baseVy : baseVy;
        // STT has no separate landing/bounce event. Aim at the receiver's
        // defense line using the actual ball origin and final vertical speed.
        const travelFrames = (defenseY - this.ball.y) / this.ball.vy;
        this.ball.vx = (targetX - this.ball.x) / travelFrames;
        sounds.playHitSound(this.ball.x, this.ball.y);
        sounds.playServeSound(this.ball.x, this.difficulty, this.ball.y, false, this.selectedServeType);
        this.addRipple(this.ball.x, this.ball.y, 'serve');

        if (this.mode === 'online') {
          // 相手にボールの初期軌跡を同期
          this.net.send('action', {
            actionType: 'serve',
            serveType: this.selectedServeType,
            x: this.ball.x,
            y: this.ball.y,
            vx: this.ball.vx,
            vy: this.ball.vy
          });
        }
      }
    }
    else if (this.state === STATE_RALLY) {
      // A return must match the ball at the exact explicit input moment.
      // Do not replay the action later from a buffered swing window.
      this.pendingSwingUntil = 0;
      this.tryPlayerReturn();
    }
  }

  /**
   * 得点獲得処理。得点理由と勝者をアナウンスし、次のラリーへ。
   * @param {number} winner 勝者プレイヤー番号 (1 or 2)
   * @param {string} reason 理由 ('miss', 'serve_fault', 'out', 'safe', 'stop', 'overtime')
   */
  awardPointTo(winner, reason) {
    // A physics frame can report more than one terminal condition (for
    // example, crossing an end line and stopping). Only one point is legal.
    if (this.state === STATE_POINT_WON) return;
    this.state = STATE_POINT_WON;
    this.updateActionButton();
    this.ball.active = false;

    // 得点が入ってプレイが止まったらボールの転がり音をミュートし、ラリーBGMも停止する
    sounds.updateBallSound(this.ball.x, this.ball.y, 0, 0);
    sounds.stopRallyMusic(reason === 'stop');

    if (reason === 'out') {
      sounds.playOutSound(this.ball.x, this.ball.y);
    }

    // 効果音の再生
    if (reason === 'out') {
      // playOutSound は上で再生済み。
    } else if (winner === this.role) {
      // 自分の得点
      sounds.playFrameSound(CANVAS_WIDTH / 2);
    } else {
      // 相手の得点 - Feature #5: パンニングのためにボールのX座標を渡す
      sounds.playMissSound(this.ball.x);
    }

    // 得点の理由案内テキスト (STT公式ルールブック「審判法 1. 主審の宣告用語」に準拠)
    let reasonText = "";
    switch (reason) {
      case 'safe':
        reasonText = "セーフ";
        break;
      case 'out':
        reasonText = "アウト";
        break;
      case 'miss':
        reasonText = "リターンミス";
        break;
      case 'stop':
        reasonText = "ストップボール";
        break;
      case 'front_stop':
        reasonText = "コートストップ";
        break;
      case 'serve_fault':
        reasonText = "フォルト";
        break;
      case 'overtime':
        reasonText = "オーバータイム";
        break;
      case 'expedite':
        reasonText = "促進ルール";
        break;
      default:
        reasonText = reason || "ポイント";
    }

    // コール発声: [終了の理由] → 「ポイント」 → [選手名] → [スコア]
    // STTルールブック審判法（27ページ）の順序に準拠
    const winnerName = this.mode === 'cpu'
      ? (winner === 1 ? 'プレイヤー' : 'CPU')
      : (winner === 1 ? 'プレイヤー 1' : 'プレイヤー 2');

    // デュース判定などの公式スコア計算 (ホスト、またはCPU戦の場合のみ加算)
    if (this.mode === 'cpu' || this.isServerAndDecider()) {
      if (winner === 1) this.scores.p1++;
      else this.scores.p2++;

      this.updateScoreboard();

      // オンライン対戦時はホスト(Player1)がスコアを決定し同期する
      if (this.mode === 'online') {
        this.net.send('action', {
          actionType: 'point',
          winner: winner,
          reason: reason,
          score1: this.scores.p1,
          score2: this.scores.p2
        });
      }
    }

    // 得点案内は審判コールに統一し、別のライブ通知で上書きしない。
    // 主審の宣告コール（例:「セーフ、ポイント プレイヤー。 1 対 0。」 / 「アウト、ポイント CPU。 0 対 1。」）
    const scoreAnnounce = `${reasonText}、ポイント ${winnerName}。 ${this.scores.p1} 対 ${this.scores.p2}。`;
    if (reason === 'stop') {
      // 停止音の再生が終わってから、主審のコールを重ねる。
      this.scheduleGameplayTask(() => narrator.speak(scoreAnnounce, true), 250);
    } else {
      narrator.speak(scoreAnnounce, true);
    }

    // スキップ方法は操作説明とゲーム画面の説明で案内する。

    // 1ゲーム（セット）終了判定 (11点先取、デュース時は2点差)
    const p1 = this.scores.p1;
    const p2 = this.scores.p2;
    const isGameFinished = (p1 >= this.maxScore || p2 >= this.maxScore) && Math.abs(p1 - p2) >= 2;

    // Feature #4: インターバルスキップ用のコールバックパターンの適用
    this.intervalSkipCallback = () => {
      this.clearGameplayTasks();
      if (isGameFinished) {
        // ゲーム獲得数をインクリメント
        const gameWinner = p1 > p2 ? 1 : 2;
        this.gameScores[gameWinner === 1 ? 'p1' : 'p2']++;
        this.updateScoreboard();

        // 3ゲームマッチの勝利条件（2ゲーム先取）
        const winThreshold = Math.ceil(this.matchGames / 2);
        if (this.gameScores.p1 >= winThreshold || this.gameScores.p2 >= winThreshold) {
          // マッチ終了（全ゲームセット）
          this.finishMatch(this.gameScores.p1 > this.gameScores.p2 ? 1 : 2);
        } else {
          // 次のゲームの準備
          const totalGames = this.gameScores.p1 + this.gameScores.p2;
          const nextGameNum = totalGames + 1;

          narrator.speak(`ゲームカウント、${this.gameScores.p1} 対 ${this.gameScores.p2}。第 ${nextGameNum} ゲームを開始します。`, true);

          // ゲーム内のスコアをリセット
          this.scores.p1 = 0;
          this.scores.p2 = 0;
          this.gameStartTime = Date.now();
          this.rallyReturnCount = 0;
          this.updateScoreboard();

          // Feature #1 / 改善⑦: CPU戦サーブ交代制（easy含め全難易度でゲームごとに交代）
          this.serverRole = nextGameNum % 2 === 1 ? 1 : 2;
          this.updateServerDisplay();

          this.scheduleGameplayTask(() => {
            this.prepareServeSequence();
          }, 3000);
        }
      } else {
        // 次のサーブ権の移行チェック（全難易度共通）
        const total = p1 + p2;
        const serviceChangePoints = p1 >= 10 && p2 >= 10 ? 1 : 2;
        if (total > 0 && total % serviceChangePoints === 0) {
          this.serverRole = this.serverRole === 1 ? 2 : 1;
          this.updateServerDisplay();
        }

        this.prepareServeSequence();
      }
    };

    const skipTimer = this.scheduleGameplayTask(() => {
      if (this.intervalSkipCallback) {
        this.intervalSkipCallback();
        this.intervalSkipCallback = null;
      }
    }, 4000);
    this.currentIntervalTimer = skipTimer;
  }

  /**
   * オンライン対戦において、Player1をスコア決定のマスターとします。
   */
  isServerAndDecider() {
    return this.role === 1;
  }

  /**
   * マッチ(試合全体)の決着がついた際の終了処理。
   */
  finishMatch(matchWinner) {
    this.matchOver = true;
    this.matchWinner = matchWinner;
    this.setGameplayChromeHidden(false);
    this.setPlayButtonsHidden(true);
    narrator.stop('finish-match');
    this.clearGameplayTasks();
    // ゲームループを停止（リザルト表示中に物理計算・描画が走り続けるのを防ぐ）
    this.stopLoop();
    // 改善⑥: CPU戦では「プレイヤー 2」でなく「CPU」と読み上げる
    const winnerName = this.mode === 'cpu'
      ? (matchWinner === 1 ? 'プレイヤー' : 'CPU')
      : (matchWinner === 1 ? 'プレイヤー 1' : 'プレイヤー 2');
    if (this.mode === 'cpu') {
      // CPU対戦では、勝ち負けで言い方を変え、最終のゲームカウントも伝える。
      const games = `ゲームカウント、あなた ${this.gameScores.p1}、CPU ${this.gameScores.p2}。`;
      narrator.speak(matchWinner === 1
        ? `マッチ終了！ 勝者は、プレイヤー です！おめでとうございます！${games}`
        : `マッチ終了。勝者は、CPU です。${games}難易度を選んで、もう一度挑戦できます。`, true);
    } else {
      narrator.speak(`マッチ終了！ 勝者は、${winnerName} です！おめでとうございます！`, true);
    }

    // 試合終了の歓声音を再生（ラリーBGMは先に停止）
    sounds.stopRallyMusic();
    sounds.stopGymAmbience();
    sounds.playCheerSound();

    // play-instructions を再表示し、リザルト画面に書き換える (Feature #11)
    const instrEl = document.getElementById('play-instructions');
    if (instrEl) {
      instrEl.removeAttribute('aria-hidden');
      instrEl.classList.remove('hidden');
      // 今回遊んだ難易度に「今回の難易度」と添え、最初にフォーカスする。
      const currentDifficulty = CPU_DIFFICULTIES.includes(this.difficulty) ? this.difficulty : 'normal';
      const difficultyButtons = CPU_DIFFICULTIES.map(difficulty => {
        const { icon, title } = DIFFICULTY_BUTTONS[difficulty];
        const badge = difficulty === currentDifficulty
          ? '\n              <span class="difficulty-badge">今回の難易度</span>' : '';
        return `<button class="btn btn-diff result-difficulty-${difficulty}" data-result-difficulty="${difficulty}">
              <span class="menu-icon" aria-hidden="true">${icon}</span>
              <span class="menu-title">${title}</span>${badge}
            </button>`;
      }).join('\n            ');
      const nextMatchActions = this.mode === 'cpu'
        ? `<div id="match-result-next-label" class="match-result-next-label">次の難易度を選択</div>
          <div class="match-result-difficulties" role="group" aria-labelledby="match-result-next-label">
            ${difficultyButtons}
          </div>`
        : `<div class="match-result-buttons">
          <button id="btn-play-again" class="btn btn-primary">もう一度プレイ</button>
        </div>`;

      instrEl.innerHTML = `<div class="match-result-overlay" role="region" aria-labelledby="match-result-title">
        <h3 id="match-result-title" class="match-result-title"><span aria-hidden="true">🏆</span> 試合終了！</h3>
        <div class="match-result-winner">勝者: ${winnerName}</div>
        <div class="match-result-score">${this.mode === 'cpu'
          ? `最終ゲームカウント：あなた ${this.gameScores.p1}ゲーム、CPU ${this.gameScores.p2}ゲーム`
          : `最終スコア ${this.gameScores.p1} - ${this.gameScores.p2}`}</div>
        ${nextMatchActions}
        <div class="match-result-buttons">
          <button id="btn-quit-to-menu" class="btn btn-secondary">メニューに戻る</button>
        </div>
      </div>`;

      const resultDifficultyButtons = instrEl.querySelectorAll('[data-result-difficulty]');
      const btnPlayAgain = document.getElementById('btn-play-again');
      const btnQuitMenu = document.getElementById('btn-quit-to-menu');

      resultDifficultyButtons.forEach((button) => {
        button.addEventListener('click', () => {
          this.difficulty = button.dataset.resultDifficulty;
          writeSetting('stt_last_difficulty', this.difficulty);
          instrEl.classList.add('hidden');
          this.restorePlayInstructions();
          this.startNewMatch();
        });
      });

      if (btnPlayAgain) {
        btnPlayAgain.addEventListener('click', () => {
          instrEl.classList.add('hidden');
          this.restorePlayInstructions();

          if (this.mode === 'online') {
            // Feature #13: オンライン対戦時は相手に rematch_accept を送信
            // 送信側も即座に startNewMatch() を呼ぶ（双方が同時にゲームを開始する）
            this.net.send('action', { actionType: 'rematch_accept' });
            this.startNewMatch();
          } else {
            this.startNewMatch();
          }
        });
      }

      if (btnQuitMenu) {
        btnQuitMenu.addEventListener('click', () => {
          this.quitGame();
        });
      }

      const currentResultButton = Array.from(resultDifficultyButtons)
        .find(button => button.dataset.resultDifficulty === currentDifficulty);
      const firstResultAction = currentResultButton || resultDifficultyButtons[0] || btnPlayAgain || btnQuitMenu;
      if (firstResultAction) firstResultAction.focus();
    }

    // Feature #13: オンライン対戦時は相手に再戦希望（offer）のみを送信する。
    // accept は「もう一度プレイ」ボタン押下時に送信される。
    if (this.mode === 'online') {
      this.net.send('action', { actionType: 'rematch_offer' });
    }
  }
}
