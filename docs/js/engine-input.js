import { STATE_MENU, STATE_SERVE_SELECT, STATE_PRE_SERVE_READY, STATE_PRE_SERVE_HEARD, STATE_SERVE_WAITING, STATE_RALLY, STATE_POINT_WON } from './constants.js?v=3.31.47';
import { sounds } from './sound-system.js?v=3.31.71';
import { narrator } from './speech-system.js?v=3.31.71';

// ボタン・リンク・入力欄など、ブラウザ標準の操作を持つ要素（とその子孫）か。
// これらへの操作は、打球やラケット移動として扱わない（タップとキー入力の両方で使う）。
const isControl = target => target?.closest?.('button, a, input, label, select, textarea');

// プレイ中の入力：ゲーム画面のタップ・クリック、キーボード、ウィンドウやタブの切り替え
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。
export class InputMethods {
  /**
   * ゲーム画面のタップ・クリックを打球やサーブのアクションとしてバインドします。
   * スワイプ（移動やスクロール）は打球として扱いません。
   */
  setupPlayAreaInput() {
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
  }

  /**
   * キー入力（矢印・Space・S・Esc）と、ウィンドウやタブの切り替え時の処理をバインドします。
   */
  setupKeyboardInput() {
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
}
