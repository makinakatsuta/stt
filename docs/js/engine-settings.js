import { narrator } from './speech-system.js?v=3.31.71';
import { readSetting, writeSetting } from './settings-storage.js?v=3.31.47';

// 起動画面・中断メニューの設定：音声の方式と速度、傾き操作、練習用の時間制限なし、ラケット位置のリセット
// GameEngine のメソッドとして game-engine.js で組み込まれる（this は GameEngine）。
export class SettingsMethods {
  /**
   * 設定欄の各コントロールにイベントをバインドし、保存済みの値で初期化します。
   */
  setupSettingsControls() {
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
  }
}
