import { Y_DEFENSE_P1, Y_DEFENSE_P2, STATE_MENU, STATE_WAITING_OPPONENT, STATE_SERVE_SELECT, STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON } from './constants.js?v=3.31.47';
import { sounds } from './sound-system.js?v=3.31.69';
import { narrator } from './speech-system.js?v=3.31.69';
import { NetworkSystem } from './network-system.js?v=3.31.69';
import { readSetting, writeSetting } from './settings-storage.js?v=3.31.47';
import { NetworkMethods } from './engine-network.js?v=3.31.69';
import { RulesMethods } from './engine-rules.js?v=3.31.69';
import { PhysicsMethods } from './engine-physics.js?v=3.31.69';
import { RenderMethods } from './engine-render.js?v=3.31.69';
import { MotionMethods } from './engine-motion.js?v=3.31.69';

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
   * HTML上の各種ボタンにイベントをバインドします。
   */
  setupEventListeners() {
    // モバイル用設定パネルの表示制御とARIALabel初期化
    if (this.isMobile) {
      const panel = document.getElementById('mobile-settings-panel');
      if (panel) panel.classList.remove('hidden');
    }

    // Feature #8: 音声速度設定スライダーのバインド＆初期化
    const speechModeSelects = ['select-speech-mode', 'select-paused-speech-mode']
      .map(id => document.getElementById(id)).filter(Boolean);
    const syncSpeechMode = () => {
      for (const select of speechModeSelects) select.value = narrator.speechMode || 'builtin';
    };
    syncSpeechMode();
    for (const select of speechModeSelects) {
      select.addEventListener('change', () => {
        narrator.setSpeechMode(select.value);
        syncSpeechMode();
      });
    }

    // Use only native click for touch, keyboard and assistive-technology activation.
    this.setupServeSelection();
    const speechTestButton = document.getElementById('btn-test-speech');
    if (speechTestButton) speechTestButton.addEventListener('click', () => {
      narrator.testSpeech();
    });
    const rangeSpeechRate = document.getElementById('range-speech-rate');
    const lblSpeechRateVal = document.getElementById('lbl-speech-rate-val');
    const slowerSpeechRate = document.getElementById('btn-speech-rate-slower');
    const fasterSpeechRate = document.getElementById('btn-speech-rate-faster');
    if (rangeSpeechRate && lblSpeechRateVal) {
      const updateSpeechRate = (value) => {
        narrator.setSpeechRate(Number(value));
        const rate = narrator.speechRate;
        const formatted = rate.toFixed(1);
        rangeSpeechRate.value = formatted;
        rangeSpeechRate.setAttribute('aria-valuetext', `${formatted}倍`);
        lblSpeechRateVal.textContent = formatted;
        if (slowerSpeechRate) slowerSpeechRate.disabled = rate <= 0.5;
        if (fasterSpeechRate) fasterSpeechRate.disabled = rate >= 2.0;
      };
      updateSpeechRate(narrator.speechRate);
      rangeSpeechRate.addEventListener('input', () => updateSpeechRate(rangeSpeechRate.value));
      for (const [button, step] of [[slowerSpeechRate, -0.1], [fasterSpeechRate, 0.1]]) {
        if (!button) continue;
        button.addEventListener('click', () => updateSpeechRate(narrator.speechRate + step));
        // Support keyboard activation supplied by assistive technology as well as
        // native click-only activation. Prevent the second native keyboard click.
        button.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          if (!event.repeat && !button.disabled) button.click();
        });
      }
    }

    // 体移動操作切り替えチェックボックスの変更監視 (Feature #17: 保存)
    const useTiltCheckbox = document.getElementById('chk-use-tilt');
    if (useTiltCheckbox) {
      useTiltCheckbox.addEventListener('change', (e) => {
        writeSetting('stt_use_tilt', e.target.checked);
        if (e.target.checked) {
          this.requestDeviceMotionPermission();
        } else {
          this.useTilt = false;
          // DeviceMotion リスナーを解除
          if (this.handleMotionBound) {
            window.removeEventListener('devicemotion', this.handleMotionBound);
            this.handleMotionBound = null;
          }
          // キー状態のクリア
          this.keys['ArrowLeft'] = false;
          this.keys['ArrowRight'] = false;
          this.keys['KeyA'] = false;
          this.keys['KeyD'] = false;
          this.motionSpeed = 0;
          this.tiltSpeed = 0;
          this.filteredMotionAccelX = 0;
          this.motionDirection = 0;
          document.getElementById('btn-calibrate-tilt').classList.add('hidden');
        }
      });
    }

    // 練習用：サービスの時間制限をなくす（CPU対戦のみ・既定はオフ・次回も同じ設定）。
    this.noServeTimeLimit = readSetting('stt_no_serve_time_limit') === 'true';
    const noTimeLimitCheckbox = document.getElementById('chk-no-time-limit');
    if (noTimeLimitCheckbox) {
      noTimeLimitCheckbox.checked = this.noServeTimeLimit;
      noTimeLimitCheckbox.addEventListener('change', () => {
        this.noServeTimeLimit = noTimeLimitCheckbox.checked;
        writeSetting('stt_no_serve_time_limit', noTimeLimitCheckbox.checked ? 'true' : 'false');
      });
    }

    // ラケット位置リセットボタンのクリック
    const btnCalibrate = document.getElementById('btn-calibrate-tilt');
    if (btnCalibrate) {
      btnCalibrate.addEventListener('click', () => {
        this.resetPaddlePosition();
        narrator.speak("ラケット位置を中央にリセットしました。");
      });
    }

    // ゲーム画面タップによるアクション (スマホ・アクセシビリティ対応)
    // canvas-container だけでなく screen-play 全体をタップ対象にして、
    // プレーに集中できるよう画面のどこをタップ/ダブルタップしてもアクションを実行できるようにする
    const screenPlay = document.getElementById('screen-play');
    const canvasContainer = document.getElementById('canvas-container');
    // Do not treat a swipe/drag used for movement as a swing on touchend.
    let touchStartPoint = null;
    let pointerStartPoint = null;
    let lastGestureAt = -Infinity;
    // Pointer events provide one authoritative tap path and prevent the
    // touchend + synthetic click pair from being interpreted twice.
    const isControl = target => target?.closest?.('button, a, input, label, select, textarea');
    const pointerActiveStates = [STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON];

    if (screenPlay && canvasContainer) {
      // Vertical swipes must reach controls below the court at large text sizes.
      // A browser-owned scroll cancels the pointer, so it cannot become a swing.
      screenPlay.style.touchAction = 'pan-y pinch-zoom';
      screenPlay.addEventListener('pointerdown', (e) => {
        if (this.isGameplayPaused || !e.isPrimary || isControl(e.target)) return;
        if (!pointerActiveStates.includes(this.state)) return;
        // Keep focus in place instead of announcing the court again on each tap.
        e.preventDefault();
        pointerStartPoint = { id: e.pointerId, x: e.clientX, y: e.clientY };
      }, { passive: false });

      screenPlay.addEventListener('pointerup', (e) => {
        if (this.isGameplayPaused || !e.isPrimary || !pointerStartPoint || pointerStartPoint.id !== e.pointerId) return;
        const start = pointerStartPoint;
        pointerStartPoint = null;
        if (isControl(e.target)) return;
        const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12;
        lastGestureAt = Date.now();
        if (moved || !pointerActiveStates.includes(this.state)) return;
        e.preventDefault();
        this.handleActionInput();
      }, { passive: false });

      screenPlay.addEventListener('pointercancel', () => {
        lastGestureAt = Date.now();
        pointerStartPoint = null;
      }, { passive: true });
    }

    // プレイ画面全体のタップハンドラ (アクションボタン類は除外)
    const handlePlayAreaAction = (e) => {
      // AT double-tap activation can send only a click (detail=0).
      // Physical clicks already have the pointerup path above.
      if (Date.now() - lastGestureAt < 500) return;
      if (this.isGameplayPaused) return;
      if (!screenPlay.contains(e.target)) return;
      const activeStates = [STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON];
      if (!activeStates.includes(this.state)) return;

      // ボタン・リンク・input 要素のクリックは除外する（誤爆防止）
      // Ignore controls and their descendants.
      if (isControl(e.target)) return;

      e.preventDefault();
      this.handleActionInput();
    };

    // PC/タブレット向けのクリックイベント（画面全体）
    document.addEventListener('click', handlePlayAreaAction);

    // スマホ向けのタッチイベント（touchend で click より早く応答）(Feature #4: STATE_POINT_WON を追加)
    document.addEventListener('touchend', (e) => {
      if (window.PointerEvent) return;
      if (!screenPlay.contains(e.target)) return;
      if (this.isGameplayPaused) return;
      const activeStates = [STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON];
      if (!activeStates.includes(this.state)) return;

      // Ignore controls and their descendants.
      if (isControl(e.target)) return;

      e.preventDefault(); // 300ms の click 遅延と二重発火を防ぐ
      const touch = e.changedTouches && e.changedTouches[0];
      const moved = touchStartPoint && touch
        ? Math.hypot(touch.clientX - touchStartPoint.x, touch.clientY - touchStartPoint.y) > 12
        : false;
      touchStartPoint = null;
      lastGestureAt = Date.now();
      if (moved) return;

      this.handleActionInput();
    }, { passive: false });

    document.addEventListener('touchcancel', () => {
      if (touchStartPoint) lastGestureAt = Date.now();
      touchStartPoint = null;
    }, { passive: true });

    // Keep gesture detection without charging.
    document.addEventListener('touchstart', (e) => {
      if (window.PointerEvent || this.isGameplayPaused || !screenPlay.contains(e.target) || isControl(e.target)) return;
      const touch = e.touches && e.touches[0];
      touchStartPoint = touch ? { x: touch.clientX, y: touch.clientY } : null;
    }, { passive: true });

    // 1. オーディオ有効化ボタン
    const btnEnableAudio = document.getElementById('btn-enable-audio');
    if (btnEnableAudio) btnEnableAudio.addEventListener('click', () => {
      try {
        sounds.init();
      } catch (error) {
        // Audio failure must not prevent the game menu from opening.
        console.warn('Audio initialization skipped:', error);
      }

      // Feature #17: 設定から体移動操作設定を復元
      const useTiltCheckbox = document.getElementById('chk-use-tilt');
      if (useTiltCheckbox) {
        const savedTilt = readSetting('stt_use_tilt');
        // 初回起動時はHTMLの初期値（ON）を維持する。保存値がある場合だけ復元する。
        useTiltCheckbox.checked = savedTilt === null ? true : savedTilt === 'true';
        // iOS Safari / iPhone版Chromeでは、モーション許可要求がユーザーの
        // 直接操作中である必要がある。音声ボタンのclickから直接呼び出す。
        if (this.isMobile && useTiltCheckbox.checked) {
          writeSetting('stt_use_tilt', 'true');
          this.requestDeviceMotionPermission();
        } else {
          // OFF設定だけは通常のchange処理で状態を反映する。
          useTiltCheckbox.dispatchEvent(new Event('change'));
        }
      }

      this.changeScreen('menu');
      narrator.speak("サウンドテーブルテニスへようこそ。モードを選択してください。");
    });

    // 2. モード選択: CPU戦 (難易度画面へ遷移)
    document.getElementById('btn-mode-cpu').addEventListener('click', () => {
      this.mode = 'cpu';
      this.role = 1; // CPU戦では自分が常にPlayer 1 (手前)
      // 前回選んだ難易度があれば、そのボタンに印を付けてフォーカスし、案内でも伝える。
      const lastDifficulty = this.getLastDifficulty();
      this.updateLastDifficultyBadges(lastDifficulty);
      this.changeScreen('difficulty',
        lastDifficulty ? document.getElementById(`btn-diff-${lastDifficulty}`) : null);
      const lastNote = lastDifficulty ? `前回は${this.difficultyLabel(lastDifficulty)}でした。` : '';
      narrator.speak(`CPUの難易度を選択してください。簡単、普通、難しいから選べます。${lastNote}`);
    });

    // 2.5 難易度選択ボタン (Feature #17: 選択した難易度を保存)
    document.getElementById('btn-diff-easy').addEventListener('click', () => {
      this.difficulty = 'easy';
      writeSetting('stt_last_difficulty', 'easy');
      this.startNewMatch();
    });
    document.getElementById('btn-diff-normal').addEventListener('click', () => {
      this.difficulty = 'normal';
      writeSetting('stt_last_difficulty', 'normal');
      this.startNewMatch();
    });
    document.getElementById('btn-diff-hard').addEventListener('click', () => {
      this.difficulty = 'hard';
      writeSetting('stt_last_difficulty', 'hard');
      this.startNewMatch();
    });
    document.getElementById('btn-difficulty-back').addEventListener('click', () => {
      this.changeScreen('menu');
    });

    // Online mode is paused; keep lobby and networking code for future use.
    // Keep the aria-disabled button focusable for keyboard and screen readers.
    const btnOnline = document.getElementById('btn-mode-online');
    if (btnOnline) {
      btnOnline.addEventListener('click', (event) => {
        event.preventDefault();
        narrator.speak('オンライン対戦は現在準備中です。');
      });
    }

    // 4. ロビー: 接続開始
    document.getElementById('btn-join-room').addEventListener('click', () => {
      const roomId = document.getElementById('input-room-id').value.trim();
      const serverAddrEl = document.getElementById('input-server-addr');
      const serverAddr = serverAddrEl ? serverAddrEl.value.trim() : '';

      // Feature #17: 接続時にもアドレス保存
      if (serverAddr) {
        writeSetting('stt_server_addr', serverAddr);
      }

      this.changeScreen('waiting');
      this.state = STATE_WAITING_OPPONENT;
      this.updateActionButton();
      document.getElementById('lbl-current-room').textContent = roomId || '自動マッチング';
      this.net.disconnectHandled = false;
      this.matchOver = false;
      this.onlineSuspended = false;
      this.clearNetworkError();
      narrator.speak("サーバーに接続しています。対戦相手を待っています。");
      this.net.connect(roomId, serverAddr);
    });

    // 5. ロビーから戻る
    document.getElementById('btn-lobby-back').addEventListener('click', () => {
      this.changeScreen('menu');
    });

    // 6. マッチングキャンセル
    document.getElementById('btn-cancel-matching').addEventListener('click', () => {
      // エラーのカウントダウンや試合開始の予約が残っていると、メニューに戻った後で
      // quitGame()・startNewMatch() が動いてしまうため止める。状態も待機中のままにしない。
      this.clearNetworkError();
      this.net.disconnect();
      this.state = STATE_MENU;
      this.updateActionButton();
      this.changeScreen('menu');
    });

    // 7. ヘルプ画面の開閉
    document.getElementById('btn-show-help').addEventListener('click', () => {
      this.openHelp();
      narrator.speak("操作方法とルール説明です。読み上げが終わったら、エスケープキーまたはメニューに戻るボタンで戻れます。");
    });
    document.getElementById('btn-close-help').addEventListener('click', () => {
      this.closeHelp();
    });

    document.getElementById('btn-paused-help').addEventListener('click', () => this.openHelp());
    document.getElementById('btn-quit-top').addEventListener('click', () => {
      if (window.confirm('TOPに戻ると、この試合の進行状況は失われます。TOPに戻りますか？')) {
        this.quitGame();
      }
    });

    // 得点ボタン：Sキーと同じく、現在の得点・ゲームカウント・サーブ権を読み上げる（スマホ向け）。
    // ボタンなのでゲーム画面のタップ（打球）としては扱われない。
    const btnScore = document.getElementById('btn-score');
    if (btnScore) {
      btnScore.addEventListener('click', (event) => {
        if (this.isGameplayPaused) return;
        narrator.speak(this.getScoreSummary(), false);
        // マウス・指で押したときは、次の Space やタップが打球になるようフォーカスを戻す。
        // キーボードや支援技術での操作（detail が 0）のときは、ボタンにとどめる。
        if (event.detail > 0) this.releaseFocusToGame();
      });
    }

    // 8. ゲームプレイ中断（確認ダイアログを表示）
    document.getElementById('btn-quit-game').addEventListener('click', () => {
      this.showQuitConfirmation();
    });
    document.getElementById('btn-quit-easy').addEventListener('click', () => {
      this.restartFromQuitConfirmation('easy');
    });
    document.getElementById('btn-quit-normal').addEventListener('click', () => {
      this.restartFromQuitConfirmation('normal');
    });
    document.getElementById('btn-quit-hard').addEventListener('click', () => {
      this.restartFromQuitConfirmation('hard');
    });
    document.getElementById('btn-cancel-quit').addEventListener('click', () => {
      this.resumeGameplay();
    });

    // キーボード入力の監視（Spaceは単押しアクション）
    document.addEventListener('keydown', (e) => {
      // 中断確認中でもEscでプレイへ戻れるようにする。
      // 一般キーを無視する処理より先に判定する必要がある。
      const isEscapeKey = e.code === 'Escape' || e.key === 'Escape' || e.key === 'Esc';
      if (!this.screens.help.classList.contains('hidden')) {
        if (isEscapeKey) {
          e.preventDefault();
          this.closeHelp();
        }
        return;
      }
      if (this.isGameplayPaused && isEscapeKey) {
        e.preventDefault();
        this.resumeGameplay();
        return;
      }

      if (this.isGameplayPaused) {
        if (e.key === 'Tab') {
          const buttons = [...document.querySelectorAll('#quit-confirm-overlay button, #quit-confirm-overlay select')];
          const first = buttons[0];
          const last = buttons[buttons.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
        return;
      }
      if (this.screens.play.classList.contains('hidden')) return;
      if (this.state === STATE_SERVE_SELECT && this.handleServeSelectionKey(e)) return;
      // Sキーで現在の得点・ゲームカウント・サーブ権を読み上げる。
      // 日本語入力中でも効くよう code も見る。修飾キー付きと入力欄は対象外。
      const isScoreKey = (e.code === 'KeyS' || e.key === 's' || e.key === 'S')
        && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (isScoreKey && !e.target?.closest?.('input, select, textarea')) {
        e.preventDefault();
        if (!e.repeat) narrator.speak(this.getScoreSummary(), false);
        return;
      }
      // Preserve native controls; Escape opens the pause menu.
      const control = isControl(e.target);
      if (control && !isEscapeKey) return;

      // code はブラウザやキーボード・スクリーンリーダーによって空になる
      // ことがあるため、key も併用して操作キーを判定する。
      const isSpaceKey = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
      const isArrowKey = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.code)
        || ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key);
      const inputCode = e.code || e.key;

      // プレイ中は矢印キーのデフォルト挙動 (スクロール) を防止して連打・長押しを円滑にする
      if (isArrowKey) {
        if (this.state !== STATE_MENU) {
          e.preventDefault();
        }
      }

      if (inputCode) this.keys[inputCode] = true;

      // スペースキーによるアクション制御 (スクロール防止)
      if (isSpaceKey) {
        e.preventDefault();
        if (!e.repeat) this.handleActionInput();
      }

      // Escキーによる中断
      if (isEscapeKey) {
        e.preventDefault();
        if (this.state !== STATE_MENU) {
          this.showQuitConfirmation();
        }
      }
    }, true);

    document.addEventListener('keyup', (e) => {
      if (this.isGameplayPaused) return;
      const isSpaceKey = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
      const inputCode = e.code || e.key;
      if (inputCode) this.keys[inputCode] = false;
      // Suppress the court's default Space action on release as well, while
      // preserving native button activation and menu keyboard behavior.
      if (!this.screens.play.classList.contains('hidden') && isSpaceKey && !isControl(e.target)) {
        e.preventDefault();
      }

    }, true);

    // ウィンドウ切り替えなどで keyup を取りこぼしても、ラケットが
    // 勝手に動き続けないように入力状態を安全にクリアする。
    const clearMovementInput = () => {
      this.keys['ArrowLeft'] = false;
      this.keys['ArrowRight'] = false;
      this.keys['KeyA'] = false;
      this.keys['KeyD'] = false;
      this.motionSpeed = 0;
      this.tiltSpeed = 0;
      this.filteredMotionAccelX = 0;
      this.motionDirection = 0;
      sounds.stopFootstepLoop(true);
    };
    window.addEventListener('blur', clearMovementInput);

    // Canvasへのフォーカス制御 (矢印キーでのブラウザスクロール防止)
    this.canvas.addEventListener('keydown', (e) => {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) return;
      clearMovementInput();
      // 別のタブやアプリに移っている間にサーブの制限時間などが進まないよう、
      // CPU戦のプレイ中は自動で中断メニューを開く（相手がいるオンライン対戦は除く）。
      if (this.mode === 'cpu' && this.loopToken) this.showQuitConfirmation();
    });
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
for (const methods of [NetworkMethods, RulesMethods, PhysicsMethods, RenderMethods, MotionMethods]) {
  for (const name of Object.getOwnPropertyNames(methods.prototype)) {
    if (name === 'constructor') continue;
    if (Object.prototype.hasOwnProperty.call(GameEngine.prototype, name)) {
      throw new Error(`GameEngine method defined twice: ${name}`);
    }
    Object.defineProperty(GameEngine.prototype, name, Object.getOwnPropertyDescriptor(methods.prototype, name));
  }
}
// ページロード時にエンジンを初期化
