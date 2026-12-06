import { STATE_MENU, STATE_WAITING_OPPONENT } from './constants.js?v=3.31.47';
import { sounds } from './sound-system.js?v=3.31.71';
import { narrator } from './speech-system.js?v=3.31.71';
import { readSetting, writeSetting } from './settings-storage.js?v=3.31.47';

// 各画面のボタン：音声の有効化、モード・難易度の選択、ロビー、ヘルプ、得点、中断メニュー
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。
export class MenuMethods {
  /**
   * 各画面のボタンにイベントをバインドします。
   */
  setupMenuButtons() {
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
  }
}
