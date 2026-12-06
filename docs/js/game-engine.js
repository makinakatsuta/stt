import { Y_DEFENSE_P1, Y_DEFENSE_P2, STATE_MENU, STATE_RALLY } from './constants.js?v=3.31.47';
import { sounds } from './sound-system.js?v=3.31.71';
import { narrator } from './speech-system.js?v=3.31.71';
import { NetworkSystem } from './network-system.js?v=3.31.71';
import { writeSetting } from './settings-storage.js?v=3.31.47';
import { NetworkMethods } from './engine-network.js?v=3.31.71';
import { RulesMethods } from './engine-rules.js?v=3.31.71';
import { PhysicsMethods } from './engine-physics.js?v=3.31.71';
import { RenderMethods } from './engine-render.js?v=3.31.71';
import { MotionMethods } from './engine-motion.js?v=3.31.71';
import { SettingsMethods } from './engine-settings.js?v=3.31.71';
import { InputMethods } from './engine-input.js?v=3.31.71';
import { MenuMethods } from './engine-menus.js?v=3.31.71';

// 物理計算 1 回あたりの時間（60 回/秒）と、1 フレームで追いつく回数の上限。
const PHYSICS_STEP_MS = 1000 / 60;
const MAX_PHYSICS_STEPS_PER_FRAME = 5;
// 60Hz の画面でフレーム間隔が少しぶれても、1 フレーム 1 回の計算を保つための許容幅。
const PHYSICS_STEP_TOLERANCE_MS = 2;

export class GameEngine {
  constructor() {
    this.canvas = document.getElementById('game-canvas');
    this.ctx = this.canvas.getContext('2d');

    // UIの切り替え用エレメント取得
    this.screens = {
      welcome: document.getElementById('screen-welcome'),
      menu: document.getElementById('screen-menu'),
      difficulty: document.getElementById('screen-difficulty'),
      lobby: document.getElementById('screen-lobby'),
      waiting: document.getElementById('screen-waiting'),
      play: document.getElementById('screen-play'),
      help: document.getElementById('screen-help')
    };

    // ゲームモード、難易度と役割
    this.mode = 'cpu'; // 'cpu' or 'online'
    this.difficulty = 'normal'; // 'easy' or 'normal' or 'hard'
    this.role = 1;      // 1: Player 1 (手前 / サーバー), 2: Player 2 (奥 / レシーバー)
    this.state = STATE_MENU;
    this.selectedServeType = null;
    this.updateActionButton();

    // ゲームオブジェクトのステート
    this.ball = { x: 400, y: 250, vx: 0, vy: 0, active: false, easyPlayerReturns: 0,
      easyReturnCount: 0, easyCpuAttempted: false };
    this.p1 = { x: 350, y: Y_DEFENSE_P1 + 50 }; // 手前 (自分)
    this.p2 = { x: 350, y: Y_DEFENSE_P2 - 50 }; // 奥 (相手 / CPU)

    // 得点とゲーム設定
    this.scores = { p1: 0, p2: 0 };
    this.gameScores = { p1: 0, p2: 0 }; // 各ゲームの獲得数
    this.serverRole = 1; // 現在のサーバー (1 or 2)
    this.matchGames = 3; // 3ゲームマッチ、2ゲーム先取を維持
    this.maxScore = 11;  // 11点先取

    // タイムアウト管理 (公式5秒ルールなどのチェック用)
    this.stateStartTime = 0;
    this.gameStartTime = 0;
    this.expediteRuleActive = false;
    this.rallyReturnCount = 0;
    this.timerInterval = null;

    this.intervalSkipCallback = null;

    // キー入力状態
    this.keys = {
      ArrowLeft: false,
      ArrowRight: false
    };
    this.lastMyPaddleX = 350;
    this.lastFootstepTime = 0;
    this.wasInCenter = false;
    // 少し早めに押した返球入力を、次の物理フレームまで保持する。
    this.pendingSwingUntil = 0;

    // 描画演出用のエフェクト配列 (波紋など)
    this.ripples = [];
    // Rendering history only; never used by physics, CPU, audio or narration.
    this.ballTrail = [];

    // ネットワーク初期化
    this.net = new NetworkSystem((msg) => this.handleNetworkMessage(msg));
    this.net.onDisconnect = (info) => this.handleNetworkDisconnect(info);
    this.net.onError = () => this.handleNetworkError();
    this.net.onConnectionLost = () => this.handleConnectionLost();
    this.net.onReconnected = () => this.handleReconnected();

    // オンライン対戦時の遅延によるフライング得点防止用のタイマー
    this.pendingScoreTimeout = null;

    // モバイル・アクセシビリティ対応用変数
    // Androidの「PC版サイト」や一部WebViewではUAにAndroidが出ないことが
    // あるため、タッチ・粗いポインター・DeviceMotionもモバイル判定に使う。
    const hasTouchInput = ('ontouchstart' in window)
      || (navigator.maxTouchPoints > 0)
      || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    const hasMotionSensor = typeof DeviceMotionEvent !== 'undefined';
    this.isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)
      || hasTouchInput
      || hasMotionSensor;
    this.useTilt = false;
    // 加速度センサー（DeviceMotion）による体移動操作
    this.motionAccelX = 0;       // 現在の横方向加速度 (m/s²)
    this.filteredMotionAccelX = 0; // 平滑化後の横方向加速度 (m/s²)
    this.motionSpeed = 0;        // 正規化されたラケット速度 (0.0〜1.0)
    this.tiltSpeed = 0;          // updatePhysics で参照する速度 (互換性維持)
    this.motionDirection = 0;    // -1: 左, 1: 右, 0: 静止
    this.motionOrientation = null; // 前回の画面角度（回転時に平滑化をリセット）
    this.handleMotionBound = null;

    // 戻る確認ダイアログ表示中は、ゲームを完全に停止する
    this.isGameplayPaused = false;
    this.gameplayPausedAt = 0;


    // イベントリスナーのバインド
    this.setupEventListeners();
  }

  /**
   * HTML上の各種ボタン・入力にイベントをバインドします。
   */
  setupEventListeners() {
    // 登録の順番は分割前と同じ。
    this.setupSettingsControls(); // 設定欄（engine-settings.js）
    this.setupPlayAreaInput();    // ゲーム画面のタップ（engine-input.js）
    this.setupMenuButtons();      // 各画面のボタン（engine-menus.js）
    this.setupKeyboardInput();    // キー入力・タブ切り替え（engine-input.js）
  }

  /**
   * 表示画面を切り替えます。
   * @param {string} screenId 画面ID ('welcome', 'menu', 'lobby', 'waiting', 'play', 'help')
   */
  changeScreen(screenId, preferredFocus = null) {
    this.setGameplayChromeHidden(screenId === 'play');
    Object.keys(this.screens).forEach(key => {
      if (key === screenId) {
        this.screens[key].classList.remove('hidden');
        // Release the previous control so document-level Space input works.
        // PC ではプレイ操作の領域へ移し、NVDA を自動でフォーカスモードにする。
        if (key === 'play') this.releaseFocusToGame();
        // Menus retain their initial focus unless a specific control is requested.
        const focusable = key === 'play'
          ? null
          : preferredFocus || this.screens[key].querySelector('button, input, [tabindex="0"]');
        if (focusable) focusable.focus();
      } else {
        this.screens[key].classList.add('hidden');
      }
    });

    // 状態を同期
    if (screenId === 'menu') {
      this.state = STATE_MENU;
      this.updateActionButton();
    }
  }

  /**
   * ゲームを安全に終了し、メニューに戻ります。
   */
  openHelp() {
    document.getElementById('btn-close-help').textContent = this.isGameplayPaused ? '中断メニューに戻る' : 'メニューに戻る';
    this.changeScreen('help');
    const title = document.getElementById('help-title');
    title.tabIndex = -1;
    title.focus();
  }

  closeHelp() {
    narrator.stop('close-help');
    this.changeScreen(this.isGameplayPaused ? 'play' : 'menu');
    document.getElementById(this.isGameplayPaused ? 'btn-paused-help' : 'btn-show-help').focus();
  }

  quitGame() {
    this.clearGameplayTasks();
    document.getElementById('quit-confirm-overlay').classList.add('hidden');
    this.gameplayPausedAt = 0;
    this.pendingSwingUntil = 0;
    sounds.stopGameplayAudio();
    this.isGameplayPaused = false;
    this.clearNetworkError();
    this.onlineSuspended = false;
    this.suspendedPointCallback = null;
    this.matchOver = false;
    this.net.disconnect();
    this.state = STATE_MENU;
    this.updateActionButton();
    this.stopLoop(); // アニメーションループを確実に停止
    sounds.updateBallSound(400, 250, 0, 0); // 音を止める
    sounds.stopRallyMusic();
    sounds.stopGymAmbience();
    narrator.stop('return-to-menu');
    this.changeScreen('menu');

    // チルト調整ボタンを非表示化、キーのクリア
    const btnCalibrate = document.getElementById('btn-calibrate-tilt');
    if (btnCalibrate) btnCalibrate.classList.add('hidden');
    this.keys['ArrowLeft'] = false;
    this.keys['ArrowRight'] = false;
    this.keys['KeyA'] = false;
    this.keys['KeyD'] = false;
    this.motionSpeed = 0;
    this.tiltSpeed = 0;
    this.filteredMotionAccelX = 0;
    this.motionDirection = 0;



    // play-instructions を元の文と表示状態に戻す（試合結果の表示を残さない）。
    this.restorePlayInstructions();
    const instrEl = document.getElementById('play-instructions');
    if (instrEl) instrEl.classList.remove('hidden');


    narrator.speak("ゲームを終了し、メニューに戻りました。");
  }

  /**
   * 戻る確認を表示し、確認中のゲーム処理・音響・入力を停止します。
   */
  // Gameplay delays share the same pause/resume clock as the game loop.
  scheduleGameplayTask(callback, delay) {
    if (!this.gameplayTasks) this.gameplayTasks = new Set();
    const task = { callback, remaining: delay, timer: null, startedAt: 0 };
    this.gameplayTasks.add(task);
    if (!this.isGameplayPaused) this.armGameplayTask(task);
    return task;
  }

  armGameplayTask(task) {
    task.startedAt = Date.now();
    task.timer = setTimeout(() => {
      task.timer = null;
      if (!this.gameplayTasks.has(task) || this.isGameplayPaused) return;
      this.gameplayTasks.delete(task);
      task.callback();
    }, task.remaining);
  }

  cancelGameplayTask(task) {
    if (!task) return;
    clearTimeout(task.timer);
    this.gameplayTasks?.delete(task);
  }

  clearGameplayTasks() {
    for (const task of this.gameplayTasks || []) this.cancelGameplayTask(task);
    this.intervalSkipCallback = null;
    this.currentIntervalTimer = null;
    this.pendingScoreTimeout = null;
  }

  pauseGameplayTasks() {
    for (const task of this.gameplayTasks || []) {
      if (task.timer === null) continue;
      clearTimeout(task.timer);
      task.timer = null;
      task.remaining = Math.max(0, task.remaining - (Date.now() - task.startedAt));
    }
  }

  resumeGameplayTasks() {
    for (const task of this.gameplayTasks || []) this.armGameplayTask(task);
  }

  showQuitConfirmation() {
    if (this.isGameplayPaused || this.screens.play.classList.contains('hidden')) return;
    // 試合終了後は中断するプレイがない。結果画面の「メニューに戻る」などを使う。
    if (this.matchOver) return;

    this.isGameplayPaused = true;
    this.gameplayPausedAt = Date.now();
    this.pauseGameplayTasks();
    this.stopLoop();
    this.keys['ArrowLeft'] = false;
    this.keys['ArrowRight'] = false;
    this.keys['KeyA'] = false;
    this.keys['KeyD'] = false;
    this.motionSpeed = 0;
    this.tiltSpeed = 0;
    this.filteredMotionAccelX = 0;
    this.motionDirection = 0;
    // A back/Escape action must silence all continuous gameplay audio while
    // the confirmation dialog is open.
    sounds.stopGameplayAudio();

    const overlay = document.getElementById('quit-confirm-overlay');
    const scoreSummary = this.getScoreSummary();
    const scoreLine = document.getElementById('quit-confirm-score');
    if (scoreLine) scoreLine.textContent = scoreSummary;
    overlay.classList.remove('hidden');
    narrator.speak(`プレイを停止しました。${scoreSummary}再開、操作方法、TOPに戻るを選べます。エスケープキーでも再開できます。`, true);
    document.getElementById('btn-cancel-quit').focus();
  }

  /**
   * 戻る確認を取り消し、停止時点のゲーム状態から再開します。
   */
  resumeGameplay() {
    if (!this.isGameplayPaused) return;

    const pausedDuration = Date.now() - this.gameplayPausedAt;
    this.stateStartTime += pausedDuration;
    if (this.gameStartTime > 0) this.gameStartTime += pausedDuration;
    this.isGameplayPaused = false;
    this.gameplayPausedAt = 0;
    document.getElementById('quit-confirm-overlay').classList.add('hidden');
    if (this.state === STATE_RALLY && this.ball.active) {
      // Recreate the rally audio only when play was resumed during an active
      // rally. The ball position/velocity is refreshed by the next frame.
      sounds.startRallyMusic();
      sounds.updateBallSound(this.ball.x, this.ball.y, this.ball.vx, this.ball.vy);
    }
    this.startLoop();
    this.releaseFocusToGame();
    narrator.speak("プレイを再開しました。");
    this.resumeGameplayTasks();
  }

  /**
   * 戻る確認から選択した難易度で新しいCPU戦を開始します。
   */
  restartFromQuitConfirmation(difficulty) {
    if (!this.isGameplayPaused) return;

    if (this.mode === 'online') {
      this.net.disconnect();
    }
    this.mode = 'cpu';
    this.role = 1;
    this.difficulty = difficulty;
    writeSetting('stt_last_difficulty', difficulty);
    this.isGameplayPaused = false;
    this.gameplayPausedAt = 0;
    document.getElementById('quit-confirm-overlay').classList.add('hidden');
    this.startNewMatch();
  }


  // ==========================================================================
  // 10. ゲームループ
  // ==========================================================================

  // 物理計算は 1 回 = 1/60 秒として調整されている。画面の更新頻度
  // （120Hz・144Hz の画面や重い端末）でゲームの速さが変わらないよう、
  // 経過時間を貯めて 1/60 秒ごとに updatePhysics() を呼ぶ（固定時間刻み）。
  startLoop() {
    this.stopLoop();

    // ループごとの目印。stopLoop()・startLoop() が呼ばれたら古いループは止まる。
    const token = {};
    this.loopToken = token;
    let lastTime = null;
    let accumulator = 0;
    const loop = (now) => {
      if (this.loopToken !== token || this.state === STATE_MENU) return;
      if (lastTime === null) {
        // 最初のフレームは従来どおり 1 回だけ進める。
        accumulator = PHYSICS_STEP_MS;
      } else {
        // 長く止まっていた後（タブ切り替えなど）に一気に進めすぎないよう上限を設ける。
        accumulator += Math.min(now - lastTime, PHYSICS_STEP_MS * MAX_PHYSICS_STEPS_PER_FRAME);
      }
      lastTime = now;
      while (accumulator >= PHYSICS_STEP_MS - PHYSICS_STEP_TOLERANCE_MS) {
        this.updatePhysics();
        accumulator -= PHYSICS_STEP_MS;
        // 試合終了・中断などでループが止められたら、残りの計算はしない。
        if (this.loopToken !== token || this.state === STATE_MENU) return;
      }
      this.draw();
      this.rafId = requestAnimationFrame(loop);
    };

    this.rafId = requestAnimationFrame(loop);
  }

  stopLoop() {
    this.loopToken = null;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}

// 機能ごとのファイルに分けたメソッドを GameEngine に組み込む。
// 同じ名前のメソッドが二重に定義されていたら、起動時にエラーにして気づけるようにする。
for (const methods of [NetworkMethods, RulesMethods, PhysicsMethods, RenderMethods, MotionMethods,
  SettingsMethods, InputMethods, MenuMethods]) {
  for (const name of Object.getOwnPropertyNames(methods.prototype)) {
    if (name === 'constructor') continue;
    if (Object.prototype.hasOwnProperty.call(GameEngine.prototype, name)) {
      throw new Error(`GameEngine method defined twice: ${name}`);
    }
    Object.defineProperty(GameEngine.prototype, name, Object.getOwnPropertyDescriptor(methods.prototype, name));
  }
}
// ページロード時にエンジンを初期化
